import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, expect, it, vi } from 'vitest';

const adapter = import.meta.resolve('svelte-adapter-uws');
const uWS = createRequire(adapter)('uWebSockets.js');
// The published adapter predating the welcome check also accepts plain JSON.
const checksWelcome = existsSync(new URL('./runtime/utils/wire-revision.js', adapter));

let connect, __rpc, configure, failure;
beforeEach(async () => {
	// Each first reader must bind to its own socket, even in a shuffled run.
	vi.resetModules();
	({ connect } = await import('svelte-adapter-uws/client'));
	({ __rpc, configure, failure } = await import('../src/client.js'));
});

async function listen(revisions) {
	const attempts = [];
	const app = uWS.App().ws('/*', {
		open(ws) {
			const revision = revisions[attempts.length];
			const frames = [];
			attempts.push(frames);
			ws.getUserData().frames = frames;
			ws.send(JSON.stringify({ type: 'welcome', sessionId: 'live', wireRevision: revision }));
		},
		message(ws, data) {
			const frame = JSON.parse(Buffer.from(data).toString());
			ws.getUserData().frames.push(frame);
			if (frame.rpc) ws.send(JSON.stringify({ topic: '__rpc', event: frame.id, data: { ok: true, data: 'received' } }));
		}
	});
	const socket = await new Promise(resolve => app.listen('127.0.0.1', 0, resolve));
	if (!socket) throw new Error('Could not open loopback socket');
	const connection = connect({
		url: 'ws://127.0.0.1:' + uWS.us_socket_local_port(socket),
		reconnectInterval: 25, maxReconnectAttempts: 1
	});
	return { attempts, connection, close() { connection.close(); uWS.us_listen_socket_close(socket); } };
}

it.runIf(checksWelcome)('keeps the last mismatch when the first reader arrives after exhaustion', async () => {
	const peer = await listen([2, undefined]);
	const values = [];
	const seen = [];
	let off;
	const stop = peer.connection.failure.subscribe(value => values.push(value));
	try {
		await expect.poll(() => values.at(-1)?.class).toBe('EXHAUSTED');
		off = failure.subscribe(value => seen.push(value));
		expect(failure.current).toMatchObject({
			kind: 'ws-close', class: 'EXHAUSTED', wireMismatch: { clientRevision: 1, serverRevision: null }
		});
		expect(seen.at(-1)).toEqual(failure.current);
		peer.connection.close();
		expect(seen.at(-1)).toBeNull();
		expect(failure.current).toBeNull();
		expect(peer.attempts).toEqual([[], []]);
	} finally { stop(); off?.(); peer.close(); }
});

it.runIf(checksWelcome)('reports both attempts and keeps application frames off incompatible sockets', async () => {
	const peer = await listen([2, 3]);
	const values = [];
	const off = failure.subscribe(value => { if (value) values.push(value); });
	try {
		configure({ protocolVersion: 71 });
		await expect(__rpc('hello/read')()).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		expect(values).toMatchObject([
			{ kind: 'ws-close', class: 'RETRY', wireMismatch: { clientRevision: 1, serverRevision: 2 } },
			{ kind: 'ws-close', class: 'RETRY', wireMismatch: { clientRevision: 1, serverRevision: 3 } },
			{ kind: 'ws-close', class: 'EXHAUSTED', wireMismatch: { clientRevision: 1, serverRevision: 3 } }
		]);
		expect(failure.current).toEqual(values.at(-1));
		expect(peer.attempts).toEqual([[], []]);
	} finally { off(); peer.close(); }
});

it('sends the application version and the queued call only after a compatible welcome', async () => {
	const peer = await listen(checksWelcome ? [2, 1] : [1]);
	const values = [];
	const off = failure.subscribe(value => values.push(value));
	try {
		configure({ protocolVersion: 71 });
		await expect(__rpc('hello/read')()).resolves.toBe('received');
		if (checksWelcome) {
			expect(peer.attempts[0]).toEqual([]);
			expect(values).toContainEqual(expect.objectContaining({
				class: 'RETRY', wireMismatch: { clientRevision: 1, serverRevision: 2 }
			}));
		}
		expect(failure.current).toBeNull();
		expect(values.at(-1)).toBeNull();
		expect(peer.attempts.at(-1).filter(frame => frame.rpc || frame.type === 'proto')).toMatchObject([
			{ type: 'proto', v: 71 }, { rpc: 'hello/read' }
		]);
	} finally { off(); peer.close(); }
});
