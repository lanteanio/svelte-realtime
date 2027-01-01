import { setFlagsFromString } from 'node:v8';
import { Script } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __register, handleRpc, live } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

setFlagsFromString('--allow-natives-syntax');
/** Whether an object lies where the next short collection finds it once nobody needs it. */
const isYoung = new Script('(value) => %InYoungGeneration(value)').runInThisContext();
isYoung({}); // Compiles it while the flag is on.
setFlagsFromString('--no-allow-natives-syntax');

describe('the functions made for one call', () => {
	let env;
	afterEach(() => { env?.cleanup(); });

	/** @param {any} ctx @param {string[]} names */
	const ages = (ctx, names) => Object.fromEntries(names.map((name) => [name, typeof ctx[name] === 'function' && isYoung(ctx[name])]));
	/** @param {string[]} names */
	const allYoung = (names) => Object.fromEntries(names.map((name) => [name, true]));

	it('tells a function behind a property from one in a constant', () => {
		const holder = {};
		holder.direct = () => holder;
		const constant = () => holder;
		holder.constant = constant;
		expect([isYoung(holder.direct), isYoung(holder.constant)]).toEqual([false, true]);
	});

	it('are young in a call', async () => {
		const names = ['publish', '_publishWire', 'tenant'];
		const platform = { ...mockPlatform(), publishBatched: () => true };
		let seen;
		__register('calls/look', live((ctx) => { seen = ages(ctx, names); }));
		handleRpc(mockWs({ id: 'ada' }), toArrayBuffer({ rpc: 'calls/look', id: '1', args: [] }), platform);
		await vi.waitFor(() => expect(seen).toEqual(allYoung(names)));
	});

	it('are young in an action of a room with everything', async () => {
		env = createTestEnv();
		const names = ['publish', 'owner', 'isOwner', 'transferOwner', 'compensate', 'setAlarm', 'getAlarm', 'deleteAlarm'];
		env.register('games', { table: live.room({
			topic: (_ctx, id) => 'table:' + id,
			topicArgs: 1,
			init: () => [],
			guard: () => true,
			owner: true,
			presence: (ctx) => ({ id: ctx.user.id }),
			history: { capture: () => ({}) },
			alarm: { id: 'close', onAlarm: () => {} },
			actions: { look: (ctx) => ages(ctx, names) }
		}) });
		const ada = env.connect({ id: 'ada' });
		expect(await ada.call('games/table/__action/look', 'one')).toEqual(allYoung(names));
	});
});
