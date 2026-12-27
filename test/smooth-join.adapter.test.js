import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';
import { expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as runtime from 'svelte-adapter-uws/plugins/smooth';
import * as adapter from 'svelte-adapter-uws/plugins/smooth/client';
import * as network from 'svelte-adapter-uws/client';
import { status, __events, __rpc } from '../src/client.js';
import { live, realtime, __register, _resetSmooth, _setSmoothRuntime } from '../src/server.js';

import { _smoothTopics } from '../src/server/smooth.js';

const WebSocket = createRequire(join(import.meta.dirname, 'fixture/package.json'))('ws');

it('keeps a still peer whose announcement arrives with the sync reply', async () => {
	const dir = mkdtempSync(join(import.meta.dirname, 'smooth-join-'));
	const initial = { x: 0, y: 0 };
	const apply = (s, cmd) => ({ ...s, x: s.x + cmd.dx });
	const shape = live.smooth({ topic: 'arena', initial, apply, tickMs: 20 });
	_setSmoothRuntime(runtime);
	__register('board/shape/__smooth/sync', shape.__smoothSync, 'board');
	const server = await createTestServer({
		handler: { ...realtime(), upgrade: req => ({ id: new URL(req.url, 'http://localhost').searchParams.get('id') }) }
	});
	const original = globalThis.WebSocket;
	const sockets = [];
	const wait = check => vi.waitFor(check, { timeout: 3000, interval: 5 });
	async function joinRoom(id) {
		const ws = new WebSocket(server.wsUrl + '?id=' + id);
		sockets.push(ws);
		const frames = [];
		ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); });
		await once(ws, 'open');
		ws.send(JSON.stringify({ rpc: 'board/shape/__smooth/sync', id, args: [] }));
		await wait(() => expect(frames.find(f => f.event === id)?.data.ok).toBe(true));
		return frames;
	}
	let view, connection, reader;
	try {
		const filename = 'client-smooth.svelte.js';
		const { js } = compileModule(readFileSync(join(import.meta.dirname, '../src', filename), 'utf8'), { filename, generate: 'client' });
		const file = join(dir, 'view.js');
		writeFileSync(file, js.code.replace(/'\.\/(.+?\.js)'/g, (_, path) => JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src', path)).href)));
		const { createSmoothView } = await import(pathToFileURL(file).href);
		const watcher = await joinRoom('bob');
		await joinRoom('departing');
		globalThis.WebSocket = class extends WebSocket {
			constructor(...args) {
				super(...args);
				reader = this;
			}
		};
		connection = network.connect({ url: server.wsUrl + '?id=ann' });
		await once(reader, 'open');
		// Keep the packets on the socket until two peers have changed.
		reader.pause();
		view = createSmoothView(adapter, network, { _sync: __rpc('board/shape/__smooth/sync') },
			{ room: [] }, status, __events, { mode: 'pull', initial, apply });
		const saw = key => watcher.some(f => f.event === 'update' && f.data.key === key);
		await wait(() => expect(saw('ann')).toBe(true));
		await joinRoom('cat');
		await wait(() => expect(saw('cat')).toBe(true));
		// These follow the same sync on the wire. An unrelated room,
		// a broken group or a stray remove flag must not erase a peer.
		const ws = _smoothTopics.get('arena').authority.get('ann').ws;
		const send = (event, data, topic = '__smooth:arena') => server.platform.send(ws, topic, event, data);
		send('remove', { key: 'cat' }, '__smooth:elsewhere');
		send('update-batch', { updates: null });
		send('update-batch', { updates: [null, { key: 'group', data: initial, remove: 1 }] });
		send('update', { key: 'bob', remove: true, data: { x: 7, y: 0, bytes: [1, 2] } });
		send('update', { key: 'ann', data: { x: 9, y: 0 } });
		sockets[1].close();
		await wait(() => expect(watcher.some(f => f.event === 'remove' && f.data.key === 'departing')).toBe(true));
		reader.resume();
		await wait(() => expect(view.self).toBe('ann'));
		const seen = new Map();
		const frame = view.sample((key, x, _y, state) => seen.set(key, state));
		expect(frame.local.x).toBe(0);
		expect([...seen.keys()].sort()).toEqual(['bob', 'cat', 'group']);
		expect(seen.get('bob')).toEqual({ x: 7, y: 0, bytes: [1, 2] });
	} finally {
		view?.destroy();
		connection?.close();
		globalThis.WebSocket = original;
		for (const ws of sockets) ws.close();
		await server.close();
		_resetSmooth();
		_setSmoothRuntime(null);
		rmSync(dir, { recursive: true, force: true });
	}
});
