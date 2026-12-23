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

it('waits for visibility when the first attempts fail before any socket opens', async () => {
	vi.resetModules();
	const { connect } = await import('svelte-adapter-uws/client');
	const { __rpc, configure } = await import('../src/client.js');
	let refuse = true;
	const server = await createTestServer({ handler: { ...realtime(), upgrade: () => (refuse ? false : {}) } });
	const tab = Object.assign(new EventTarget(), { hidden: true });
	const events = [];
	let connection, stop, status;
	try {
		vi.stubGlobal('document', tab);
		__register('visibility/refused', live.public(live(() => 'pong')));
		connection = connect({ url: server.wsUrl, reconnectInterval: 30, maxReconnectInterval: 60 });
		stop = connection.status.subscribe(value => { status = value; });
		configure({
			offline: { queue: true },
			onConnect() { events.push('open'); },
			onDisconnect() { events.push('close'); }
		});
		await expect.poll(() => events.includes('close')).toBe(true);
		refuse = false;
		await expect(__rpc('visibility/refused')()).resolves.toBe('pong');
		expect(status).toBe('suspended');
		expect(events).not.toContain('open');
		tab.hidden = false;
		tab.dispatchEvent(new Event('visibilitychange'));
		expect(events.filter(e => e === 'open')).toEqual(['open']);
		expect(events.at(-1)).toBe('open');
	} finally {
		stop?.();
		connection?.close();
		vi.unstubAllGlobals();
		await server.close();
		_prepareHmr();
	}
}, 20000);

it('reports a reconnect at once when the first hidden socket drops before the tab is shown', async () => {
	vi.resetModules();
	const { connect } = await import('svelte-adapter-uws/client');
	const { __rpc, configure } = await import('../src/client.js');
	const server = await createTestServer({ handler: realtime() });
	const tab = Object.assign(new EventTarget(), { hidden: true });
	const events = [];
	let connection, stop, status, socket;
	try {
		vi.stubGlobal('document', tab);
		__register('visibility/first', live.public(live((ctx) => { socket = ctx.ws; return 'pong'; })));
		connection = connect({ url: server.wsUrl, reconnectInterval: 30, maxReconnectInterval: 60 });
		stop = connection.status.subscribe(value => { status = value; });
		configure({
			offline: { queue: true },
			onConnect() { events.push('open'); },
			onDisconnect() { events.push('close'); }
		});
		await expect(__rpc('visibility/first')()).resolves.toBe('pong');
		expect(events).toEqual([]);
		socket.end(1012, 'restart');
		await expect.poll(() => events).toEqual(['close', 'open']);
		expect(status).toBe('suspended');
		tab.hidden = false;
		tab.dispatchEvent(new Event('visibilitychange'));
		expect(status).toBe('open');
		expect(events).toEqual(['close', 'open']);
	} finally {
		stop?.();
		connection?.close();
		vi.unstubAllGlobals();
		await server.close();
		_prepareHmr();
	}
}, 20000);
