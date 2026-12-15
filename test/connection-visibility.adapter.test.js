import { expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __register, _prepareHmr, live, realtime } from '../src/server.js';

it.each(['before opening', 'after opening', 'while offline'])('waits for visibility when configured %s, then recovers in the background', async (when) => {
	vi.resetModules();
	const { connect } = await import('svelte-adapter-uws/client');
	const { __rpc, configure, simulateOffline, resumeOnline } = await import('../src/client.js');
	const server = await createTestServer({ handler: realtime() });
	const tab = Object.assign(new EventTarget(), { hidden: true });
	const show = (visible) => {
		tab.hidden = !visible;
		tab.dispatchEvent(new Event('visibilitychange'));
	};
	const events = [];
	let socket, connection, stop, status;
	try {
		vi.stubGlobal('document', tab);
		__register('visibility/ping', live.public(live(ctx => {
			socket = ctx.ws;
			return 'pong';
		})));
		connection = connect({ url: server.wsUrl });
		stop = connection.status.subscribe(value => { status = value; });
		const ping = __rpc('visibility/ping');
		if (when !== 'before opening') await expect.poll(() => status).toBe('suspended');
		if (when === 'while offline') {
			await expect(ping()).resolves.toBe('pong');
			simulateOffline();
			await expect.poll(() => status).toBe('disconnected');
		}
		configure({
			offline: { queue: true },
			onConnect() { events.push('open'); },
			onDisconnect() { events.push('close'); }
		});
		const pending = ping();
		if (when === 'while offline') resumeOnline();
		await expect(pending).resolves.toBe('pong');
		expect(status).toBe('suspended');
		expect(events).toEqual([]);
		show(true);
		expect(events).toEqual(['open']);
		show(false);
		show(true);
		expect(events).toEqual(['open']);
		show(false);
		socket.end(1012, 'restart');
		await expect.poll(() => events.slice(), { timeout: 10000 }).toEqual(['open', 'close', 'open']);
		expect(status).toBe('suspended');
		await expect(ping()).resolves.toBe('pong');
		show(true);
		expect(events).toEqual(['open', 'close', 'open']);
	} finally {
		stop?.();
		connection?.close();
		vi.unstubAllGlobals();
		await server.close();
		_prepareHmr();
	}
}, 20000);
