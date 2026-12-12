import { afterEach, expect, it } from 'vitest';
import * as smoothPlugin from 'svelte-adapter-uws/plugins/smooth';
import { getIdentityKey, live, realtime, _resetSmooth, _setSmoothRuntime } from '../src/server.js';
import { _smoothTopics } from '../src/server/smooth.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { createTestContext } from '../src/testing.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

afterEach(() => {
	_resetSmooth();
	_setSmoothRuntime(null);
	_resetTenantResolver();
});

it('captures the wire publisher before a shared room action shadows the test context publisher', async () => {
	const room = live.room({
		scope: 'shared',
		topic: () => 'commons',
		topicArgs: 0,
		init: () => [],
		actions: { say: (ctx, value) => ctx.publish('created', value) }
	});
	const ctx = createTestContext({ tenantId: 'acme', user: { id: 'editor' } });
	const sent = [];
	const publish = ctx.publish = (...args) => { sent.push(args); return true; };
	await room.__actions.say(ctx, 'hello');
	expect(sent).toEqual([['@s/commons', 'created', 'hello', { seq: false }]]);
	expect(ctx.publish).toBe(publish);
});

it('routes shared Smooth actions and commands by participant and current view, preserving the caller tenant', async () => {
	_setSmoothRuntime(smoothPlugin);
	const platform = mockPlatform();
	platform.subscribeHook = realtime({ tenant: user => user.org ?? null }).subscribe;
	const member = tenantId => {
		const user = { id: 'editor', org: tenantId };
		return { user, tenantId, ws: mockWs(user), platform };
	};
	const delivered = [];
	const world = live.smooth({
		scope: 'shared',
		topic: 'garden',
		guard(ctx) { if (ctx.tenantId === 'blocked') throw new Error('Membership required'); },
		initial: { x: 0 },
		apply: (state, cmd) => ({ x: state.x + cmd.dx }),
		onAction: (ctx, value) => delivered.push([ctx.tenantId, getIdentityKey(ctx, { scope: 'shared' }), value])
	});
	const acme = member('acme');
	const beta = member('beta');
	const guest = member(null);
	const view = { __smoothView: '6272b072-8612-4c12-b2e6-f044b22dd234' };
	const next = { __smoothView: 'd609924d-3078-42cc-9471-bd1f4881fa4c' };
	for (const ctx of [acme, beta, guest]) {
		const basis = await world.__smoothSync(ctx, view);
		expect(basis.you).toBe(getIdentityKey(ctx.ws, { scope: 'shared' }));
	}
	await world.__smoothSync(acme, next);
	await world.__smoothAction(acme, 'stale', view);
	await world.__smoothAction(acme, 'first', next);
	await world.__smoothAction(beta, 'second', view);
	await world.__smoothAction(guest, 'third', view);
	await expect(world.__smoothAction(member('blocked'), 'denied', view)).rejects.toMatchObject({ code: 'FORBIDDEN' });
	expect(delivered).toEqual([
		['acme', '@t/acme/editor', 'first'],
		['beta', '@t/beta/editor', 'second'],
		[null, 'editor', 'third']
	]);
	const batch = [{ id: 1, cmd: { dx: 1 } }];
	await world.__smoothCommand(acme, batch, view);
	await world.__smoothCommand(beta, batch, view);
	const { authority } = _smoothTopics.get('@s/garden');
	expect(authority.get('@t/beta/editor').lastAcceptedCmdId).toBe(1);
	expect(authority.get('@t/acme/editor').lastAcceptedCmdId).not.toBe(1);
	await world.__smoothCommand(acme, batch, next);
	expect(authority.get('@t/acme/editor').lastAcceptedCmdId).toBe(1);
});
