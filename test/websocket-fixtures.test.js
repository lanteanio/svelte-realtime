import { expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { MockWebSocket } from './helpers/mock-websocket.js';
import { installLossyWebSocket } from './helpers/lossy-websocket.js';
import { installNativeFaults } from './client-recovery/faults.browser.js';

it('opens each scripted connection with one revision 1 welcome and a fresh session', async () => {
	const sessions = new Set();
	for (let i = 0; i < 2; i++) {
		const socket = new MockWebSocket('ws://localhost');
		const events = [];
		socket.onopen = () => events.push('open');
		socket.onmessage = event => events.push(JSON.parse(event.data));
		await Promise.resolve();
		socket.open();
		expect(events).toEqual(['open', {
			type: 'welcome', wireRevision: 1, sessionId: expect.any(String), maxPayloadLength: 1048576
		}]);
		sessions.add(events[1].sessionId);
		socket.close();
	}
	expect(sessions.size).toBe(2);
});

it.each(['lossy', 'browser'])('observes one frame after restoring the %s socket handler', async kind => {
	const server = await createTestServer({ handler: {}, authorizeWireSubscribe: 'strict' });
	let lossy, socket;
	try {
		const received = [];
		if (kind === 'lossy') {
			lossy = installLossyWebSocket();
			lossy.link.inbound = (event, deliver) => {
				received.push(JSON.parse(event.data));
				deliver();
			};
			socket = new WebSocket(server.wsUrl);
		} else {
			vi.stubGlobal('window', { WebSocket });
			installNativeFaults();
			socket = new window.WebSocket(server.wsUrl);
		}
		const first = Promise.withResolvers();
		socket.onerror = first.reject;
		socket.onmessage = first.resolve;
		const saved = socket.onmessage;
		socket.onmessage = () => {};
		socket.onmessage = saved;
		const welcome = JSON.parse((await first.promise).data);
		expect(welcome.type).toBe('welcome');
		expect(kind === 'lossy' ? received : window.__gapWire.received()).toEqual([welcome]);
		expect(socket.onmessage).toBe(first.resolve);
		socket.onmessage = null;
		expect(socket.onmessage).toBeNull();
	} finally {
		socket?.close();
		lossy?.restore();
		vi.unstubAllGlobals();
		await server.close();
	}
});
