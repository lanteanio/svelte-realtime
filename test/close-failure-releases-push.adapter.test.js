// A departure that cannot be relayed makes close() throw after it drained the
// smooth rooms. The socket's entry in the registry shared by push, notify and
// revoke must go all the same: nothing else cleans up those strong maps.

import { afterEach, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { live, realtime, close, _setSmoothRuntime, _resetSmooth, _resetLifecycle } from '../src/server.js';
import { _revocationByUserId, _revocationBySessionId } from '../src/server/revoke.js';

let server;
afterEach(async () => {
	await server?.close();
	_resetSmooth();
	_setSmoothRuntime(null);
	_resetLifecycle?.();
});

it('releases the push entry of a socket whose smooth departure fails', async () => {
	_setSmoothRuntime(smooth);
	const natives = [];
	const hooks = realtime();
	server = await createTestServer({ handler: {
		...hooks,
		upgrade: () => ({ id: 'alice', userId: 'alice', sessionId: 'session' }),
		open(ws, ctx) { natives.push(ws); return hooks.open(ws, ctx); },
		close() {}
	} });
	const room = live.smooth({ topic: 'pond', tickMs: 16, initial: { x: 1, y: 1 }, apply: (state) => state });
	const client = new WebSocket(server.wsUrl);
	await new Promise((resolve, reject) => { client.onopen = resolve; client.onerror = reject; });
	await expect.poll(() => natives.length).toBe(1);
	await room.__smoothSync({ ws: natives[0], platform: server.platform, user: { id: 'alice' } });
	const routes = () => [_revocationByUserId.has('alice'), _revocationBySessionId.has('session')];
	expect(routes()).toEqual([true, true]);

	const publish = server.platform.publishWire;
	server.platform.publishWire = (topic, event, ...rest) => {
		if (event === 'remove') throw new Error('relay down');
		return publish.call(server.platform, topic, event, ...rest);
	};
	try { expect(() => close(natives[0], { platform: server.platform })).toThrow('relay down'); }
	finally { server.platform.publishWire = publish; client.close(); }
	expect(routes()).toEqual([false, false]);
});
