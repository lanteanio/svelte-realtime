import { afterEach, describe, expect, it } from 'vitest';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { createTestServer } from 'svelte-adapter-uws/testing';

let server;
afterEach(async () => { _resetTenantResolver(); await server?.close(); });

describe('per-tenant publish wrappers on the shared helper bag', () => {
	it('reuses a tenant\'s wrappers and drops them once many other tenants have passed', async () => {
		_setTenantResolver((user) => user.org);
		const ready = Promise.withResolvers();
		server = await createTestServer({ handler: {
			open(ws, { platform }) { ready.resolve(platform.subscribe(ws, '@t/match-0/score')); }
		} });
		const client = new WebSocket(server.wsUrl);
		const frames = [];
		client.onmessage = ({ data }) => frames.push(JSON.parse(data));
		expect(await ready.promise).toBeNull();
		const base = server.platform;
		const visit = (org) => {
			const user = { id: 'u', org };
			return _buildCtx(user, null, base, _getCtxHelpers(base), null);
		};
		const first = visit('match-0');
		expect(visit('match-0').publishBatched).toBe(first.publishBatched);
		for (let i = 1; i <= 5000; i++) visit('match-' + i);
		expect(visit('match-0').publishBatched).toBe(first.publishBatched);
		for (let i = 5001; i <= 12_000; i++) visit('match-' + i);
		const again = visit('match-0');
		expect(again.publishBatched).not.toBe(first.publishBatched);
		again.publish('score', 'set', 1);
		first.publish('score', 'set', 2);
		await expect.poll(() => frames.filter(f => f.topic === '@t/match-0/score').map(f => f.data)).toEqual([1, 2]);
		client.close();
	});
});
