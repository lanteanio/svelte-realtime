// A document and a presence roster share a connection. Wire capabilities
// are independent, and JSON readers receive the same edits and field diffs.
import { expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createPresenceWireCodec } from 'svelte-adapter-uws/plugins/presence';
import { decodeCrdt } from 'svelte-adapter-uws/plugins/crdt';
import { live, realtime, __register, _prepareHmr, _resetCrdt } from '../src/server.js';
import * as Y from 'yjs';

// A provider with per-socket codec state cannot share presence encodes.
const codec = createPresenceWireCodec();

it.skipIf(Boolean(codec.state))('shares presence state and field diffs on schema 1 alongside document edits', async () => {
	const url = import.meta.resolve('svelte-adapter-uws/plugins/presence');
	const { parseBinaryFrame } = await import(new URL('../../runtime/wire.js', url).href);
	const { decodePresence } = await import(new URL('./codec.js', url).href);
	const topic = 'board-roster';
	const doc = live.doc({ topic: 'board-content' });
	__register('board/join', live(async ctx => { await ctx.platform.subscribe(ctx.ws, topic); }));
	__register('board/content/__doc/sync', doc.__docSync, 'board');
	__register('board/content/__doc/update', doc.__docUpdate, 'board');
	const server = await createTestServer({ handler: realtime() });
	const sockets = [];
	const edits = new Y.Doc();
	async function join(caps) {
		const ws = new WebSocket(server.wsUrl);
		sockets.push(ws);
		ws.binaryType = 'arraybuffer';
		const text = [], binary = [];
		ws.onmessage = ({ data }) => {
			if (typeof data === 'string') text.push(JSON.parse(data));
			else binary.push(parseBinaryFrame(new Uint8Array(data)));
		};
		await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
		ws.send(JSON.stringify({ type: 'hello', caps }));
		ws.send(JSON.stringify({ rpc: 'board/join', args: [], id: 'join' }));
		ws.send(JSON.stringify({ rpc: 'board/content/__doc/sync', args: [[], 1], id: 'sync' }));
		await vi.waitFor(() => expect(text.filter(m => m.topic === '__rpc' && m.data.ok)).toHaveLength(2));
		return { ws, text, binary };
	}
	try {
		expect(codec.capability).toBe('presence.protocol:1');
		expect(codec.schemaVersion).toBe(1);
		const [editor, plain, first, second] = await Promise.all([
			join([]), join([]), join(['presence.protocol:1', 'crdt.protocol:1']), join(['presence.protocol:1', 'crdt.protocol:1'])
		]);
		const state = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [i, { typing: false }]));
		const diff = { joins: {}, leaves: {}, updates: { '3': { typing: true, selection: [1, 4] } } };
		const wire = { ...codec, encode: vi.fn(codec.encode) };
		server.platform.publishWire(topic, 'state', state, wire, { seq: false });
		server.platform.publishWire(topic, 'diff', diff, wire, { seq: false });
		edits.getMap('root').set('title', 'example');
		const bytes = Y.encodeStateAsUpdate(edits);
		editor.ws.send(JSON.stringify({ rpc: 'board/content/__doc/update', args: [Array.from(bytes), 1] }));
		for (const peer of [first, second]) {
			await vi.waitFor(() => expect(peer.binary).toHaveLength(3));
			const [roster, change, update] = peer.binary;
			expect(roster.schemaVersion).toBe(1);
			expect(change.schemaVersion).toBe(1);
			expect(change.payload[0]).toBe(4);
			expect(decodePresence(roster.payload)).toEqual({ event: 'state', data: state });
			expect(decodePresence(change.payload)).toEqual({ event: 'diff', data: diff });
			expect(decodeCrdt(update.payload)).toEqual({ event: 'crdt', data: { op: 'update', bytes } });
		}
		expect(wire.encode).toHaveBeenCalledTimes(2);
		await vi.waitFor(() => expect(plain.text.find(m => m.event === 'crdt')?.data.bytes).toEqual(Array.from(bytes)));
		expect(plain.text.filter(m => m.topic === topic).map(m => m.data)).toEqual([state, diff]);
		expect(plain.binary).toHaveLength(0);
	} finally {
		for (const ws of sockets) ws.close();
		edits.destroy();
		await server.close();
		_resetCrdt();
		_prepareHmr();
	}
});
