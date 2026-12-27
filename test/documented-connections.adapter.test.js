import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { createCursor } from 'svelte-adapter-uws/plugins/cursor';
import { createPresence } from 'svelte-adapter-uws/plugins/presence';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { mockRedisClient } from 'svelte-adapter-uws-extensions/testing';
import { writable } from 'svelte/store';
import { typeCheckProblem } from '../scripts/check-doc-code.js';
import * as serverExports from '../src/server.js';
import { findExample, runExample } from './helpers/doc-example.js';
import { cleanups, openTab, serve, start, stopAll } from './helpers/example-app.js';

const { __register, _resetPushRegistry, live, publish } = serverExports;
const modules = { 'svelte-realtime/server': serverExports };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(async () => {
	await stopAll();
	_resetPushRegistry();
	vi.unstubAllGlobals();
});

/** A document whose tab can be hidden and shown. */
function stubDocument() {
	const page = Object.assign(new EventTarget(), { hidden: false });
	vi.stubGlobal('document', page);
	return (hidden) => {
		page.hidden = hidden;
		page.dispatchEvent(new Event('visibilitychange'));
	};
}

/** Give a tab a stream and a way for the server to drop its connection. */
async function streamAndDrop(tab) {
	let socket;
	__register('rooms/rows', live.public(live.stream('rows', async (ctx) => { socket = ctx.ws; return [{ id: 1 }]; })));
	const rows = tab.watch(tab.__stream('rooms/rows', { merge: 'crud', key: 'id' }));
	await expect.poll(() => rows.value).toEqual([{ id: 1 }]);
	return () => socket.end(1012, 'restart');
}

it.each([
	['src/server.d.ts', 'cursors.hooks.message'],
	['MIGRATION.md', 'cursors.hooks.message']
])('routes moves, snapshots and presence fields to the plugins in %s', async (document, text) => {
	const cursors = createCursor({ select: ({ id }) => ({ id }) });
	const presence = createPresence({ clientUpdateFields: ['typing'] });
	cleanups.push(() => { cursors.clear(); presence.clear(); });
	let message;
	await runExample(findExample(document, text), {
		'svelte-realtime/server': { createMessage: (options) => (message = serverExports.createMessage(options)) },
		'#lib/server/redis.js': { cursors, presence }
	}, {
		cursors, presence, createMessage: (options) => (message = serverExports.createMessage(options))
	});
	__register('boards/cards', live.public(live.stream('board', async () => [], {
		onSubscribe: (ctx, topic) => presence.join(ctx.ws, topic, ctx.platform)
	})));
	const server = await start({ message });
	const join = async (user) => {
		const tab = await openTab(server, user);
		const cards = tab.watch(tab.__stream('boards/cards', { merge: 'crud', key: 'id' }));
		await expect.poll(() => cards.value).toEqual([]);
		const { cursor, move } = await import('svelte-adapter-uws/plugins/cursor/client');
		const plugin = await import('svelte-adapter-uws/plugins/presence/client');
		return { move, presenceUpdate: plugin.presenceUpdate, others: tab.watch(cursor('board')), users: tab.watch(plugin.presence('board')) };
	};
	const ann = await join('ann');
	const ben = await join('ben');
	await expect.poll(() => ben.users.value?.map(({ id }) => id).sort()).toEqual(['ann', 'ben']);
	const positions = (tab) => [...(tab.others.value?.values() ?? [])].map(({ user, data }) => [user.id, data]);
	// The plugin clients send nothing without a window.
	const inBrowser = async (send) => {
		vi.stubGlobal('window', new EventTarget());
		send();
		await pause(50);
		vi.stubGlobal('window', undefined);
	};
	await inBrowser(() => {
		ann.move('board', { x: 3, y: 4 });
		ann.presenceUpdate('board', { typing: true });
	});
	await expect.poll(() => positions(ben)).toEqual([['ann', { x: 3, y: 4 }]]);
	await expect.poll(() => ben.users.value.find(({ id }) => id === 'ann')).toEqual({ id: 'ann', typing: true });
	const late = await join('cleo');
	await expect.poll(() => positions(late)).toEqual([['ann', { x: 3, y: 4 }]]);
});

it.each([
	['the adapter', "import { createCursor } from 'svelte-adapter-uws/plugins/cursor';\nimport { createPresence } from 'svelte-adapter-uws/plugins/presence';", ''],
	['Redis', "import { createCursor } from 'svelte-adapter-uws-extensions/redis/cursor';\nimport { createPresence } from 'svelte-adapter-uws-extensions/redis/presence';", 'createRedisClient()']
])('type-checks the plugin routing in strict TypeScript with the plugins of %s', { timeout: 30000 }, (_, imports, client) => {
	const setup = [
		findExample('src/server.d.ts', "adapter: 'svelte-adapter-uws'").content,
		"import { createMessage } from 'svelte-realtime/server';", imports,
		"import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';",
		`const cursors = createCursor(${client});`, `const presence = createPresence(${client});`, ''
	].join('\n');
	const content = setup + findExample('src/server.d.ts', 'cursors.hooks.message').content;
	expect(typeCheckProblem({ language: 'ts', content })).toBeNull();
	expect(typeCheckProblem({ language: 'ts', content: content.replace('msg, platform };', 'msg };') })).toContain("'platform' is missing");
});

it.each(['docs/push.md', 'src/client.d.ts'])('answers a push from the newest tab only, with the handler of %s', async (document) => {
	const asked = [];
	const register = (tab, name) => runExample(findExample(document, "onPush('confirm-delete'"), { 'svelte-realtime/client': tab }, {
		$props: () => ({}),
		$effect: (run) => cleanups.push(run()),
		confirm: (question) => { asked.push([name, question]); return name === 'newer'; }
	});
	live.configurePush({ identify: (ws) => ws.getUserData().id });
	const server = await start();
	const push = () => live.push({ userId: 'ann' }, 'confirm-delete', { itemId: 42 }, { timeoutMs: 500 });
	const connected = (count) => expect.poll(() => server.wsConnections).toHaveLength(count);

	await register(await openTab(server, 'ann'), 'older');
	await connected(1);
	expect(await push()).toEqual({ confirmed: false });
	const newer = await openTab(server, 'ann');
	await connected(2);
	await expect(push()).rejects.toMatchObject({ code: 'TIMEOUT' });
	cleanups.push(newer.onPush('other', () => {}));
	const before = performance.now();
	await expect(push()).rejects.toThrow(/confirm-delete/);
	expect(performance.now() - before).toBeLessThan(400);
	await register(newer, 'newer');
	expect(await push()).toEqual({ confirmed: true });
	expect(asked).toEqual([['older', 'Delete item 42?'], ['newer', 'Delete item 42?']]);
});

it('follows a changing room with the examples of onDerived', async () => {
	const rows = { a: [{ id: 1 }], b: [{ id: 2 }] };
	__register('rooms/roomMessages', live.public(live.stream((ctx, room) => 'chat:' + room, async (ctx, room) => rows[room], { merge: 'crud', key: 'id' })));
	const tab = await openTab(await start(), 'ann');
	const roomMessages = tab.__stream('rooms/roomMessages', { merge: 'crud', key: 'id' }, true);
	const open = async (roomId) => {
		let messages;
		await runExample(findExample('src/client.d.ts', 'roomMessages(roomId)'), { '$live/rooms': { roomMessages } },
			{ $props: () => ({ roomId }), $derived: (store) => { messages = store; } });
		return tab.watch(messages);
	};
	const roomId = writable('b');
	let last;
	await runExample(findExample('src/client.d.ts', 'const lastEvent'), {},
		{ roomId, onDerived: (...args) => { last = tab.watch(tab.onDerived(...args)); } });
	const { denials } = await import('svelte-adapter-uws/client');
	const denied = tab.watch(denials);
	await expect.poll(() => denied.value).toMatchObject({ topic: 'chat:b', reason: 'FORBIDDEN' });

	const inRoom = await open('a');
	await expect.poll(() => inRoom.value).toEqual([{ id: 1 }]);
	roomId.set('a');
	await pause(100);
	publish('chat:b', 'created', { id: 3 });
	publish('chat:a', 'created', { id: 4 });
	await expect.poll(() => inRoom.value).toEqual([{ id: 1 }, { id: 4 }]);
	await expect.poll(() => last.value).toMatchObject({ topic: 'chat:a', event: 'created', data: { id: 4 } });
	const next = await open('b');
	await expect.poll(() => next.value).toEqual([{ id: 2 }]);
	roomId.set('b');
	await pause(100);
	publish('chat:b', 'created', { id: 5 });
	await expect.poll(() => last.value).toMatchObject({ topic: 'chat:b', data: { id: 5 } });
});

it('acts once per reconnect with the connection hooks and quiescent examples', async () => {
	const hide = stubDocument();
	const calls = [];
	const tab = await openTab(await start(), 'ann');
	await runExample(findExample('docs/connection-hooks.md', 'let dropped'), {
		'$app/navigation': { invalidateAll: () => calls.push('reload') }, 'svelte-realtime/client': tab
	}, { showBanner: () => calls.push('banner'), hideBanner: () => calls.push('hide') });
	await runExample(findExample('src/client.d.ts', 'reconnected and all streams caught up'), { 'svelte-realtime/client': tab },
		{ console: { log: () => calls.push('caught up') } });
	const drop = await streamAndDrop(tab);
	hide(true);
	hide(false);
	const more = tab.watch(tab.__stream('rooms/rows', { merge: 'crud', key: 'id' }, true)('again'));
	await expect.poll(() => more.value).toEqual([{ id: 1 }]);
	expect(calls).toEqual([]);

	const once = ['banner', 'caught up', 'hide', 'reload'];
	drop();
	await expect.poll(() => [...calls].sort(), { timeout: 10000 }).toEqual(once);
	hide(true);
	hide(false);
	await pause(200);
	expect([...calls].sort()).toEqual(once);
}, 20000);

it('tells clients about an open breaker with the hooks file of the Redis guide', async () => {
	const breakers = [];
	const { init, ...hooks } = await runExample(findExample('docs/redis.md', 'bus.hooks.open(ws, ctx)'), {
		...modules,
		'svelte-adapter-uws-extensions/breaker': { createCircuitBreaker: (options) => { breakers.push(createCircuitBreaker(options)); return breakers[0]; } },
		'svelte-adapter-uws-extensions/redis': { createRedisClient: () => mockRedisClient() },
		'svelte-adapter-uws-extensions/redis/pubsub': { createPubSubBus }
	});
	const server = await serve({ ...hooks, init: (ctx) => {
		// The test server measures no load, and the bus asks for both members.
		ctx.platform.onPressure ??= () => () => {};
		ctx.platform.onPublishRate ??= () => () => {};
		return init(ctx);
	} });
	cleanups.push(() => hooks.shutdown({ platform: server.platform }));
	const tab = await openTab(server, 'ann');
	const health = tab.watch(tab.health);
	const degradation = tab.watch(tab.degradation);
	await expect.poll(() => server.wsConnections).toHaveLength(1);
	expect(health.value).toBe('healthy');
	for (let failures = 0; failures < 4; failures++) breakers[0].failure(new Error('Redis is down'));
	await pause(100);
	expect(health.value).toBe('healthy');
	breakers[0].failure(new Error('Redis is down'));
	await expect.poll(() => health.value, { timeout: 5000 }).toBe('degraded');
	expect(degradation.value.active).toBe(true);
	breakers[0].reset();
	await expect.poll(() => health.value, { timeout: 5000 }).toBe('healthy');
});

it('stops deliveries as soon as the state in memory changes with the policy of the guide', async () => {
	const load = (building) => runExample(findExample('docs/delivery-authorization.md', 'export const revokedSessions'), { '$app/environment': { building } }, { db: {
		sessions: { revokedIds: async () => ['s-old'] },
		scanners: { byEvent: async () => [['e1', new Set(['ann', 'ben'])]] }
	} });
	expect((await load(true)).revokedSessions.size).toBe(0);
	const { revokedSessions, scannersOf } = await load(false);
	expect(revokedSessions).toEqual(new Set(['s-old']));
	const hooks = await runExample(findExample('docs/delivery-authorization.md', 'revokedSessions.has('), {
		...modules, '#lib/server/access.js': { revokedSessions, scannersOf }
	});
	__register('checkin/scans', live.public(live.stream((ctx, eventId) => 'scans:' + eventId, async () => [], { merge: 'crud', key: 'id' })));
	const server = await serve({ ...hooks, upgrade: ({ url }) => {
		const id = new URL(url, 'http://localhost').searchParams.get('user');
		return { id, sessionId: 's-' + id };
	} });
	const open = async (user) => {
		const tab = await openTab(server, user);
		const scans = tab.watch(tab.__stream('checkin/scans', { merge: 'crud', key: 'id' }, true)('e1'));
		await expect.poll(() => scans.value).toEqual([]);
		return () => scans.value.map(({ id }) => id);
	};
	const ann = await open('ann');
	const ben = await open('ben');
	publish('scans:e1', 'created', { id: 1 });
	await expect.poll(() => [ann(), ben()]).toEqual([[1], [1]]);
	scannersOf.get('e1').delete('ben');
	publish('scans:e1', 'created', { id: 2 });
	await expect.poll(ann).toEqual([1, 2]);
	revokedSessions.add('s-ann');
	publish('scans:e1', 'created', { id: 3 });
	await pause(200);
	expect([ann(), ben()]).toEqual([[1, 2], [1]]);
});

it('shows the documentation of configure on hover', () => {
	const path = fileURLToPath(new URL('../src/client.d.ts', import.meta.url));
	const service = ts.createLanguageService({
		getScriptFileNames: () => [path],
		getScriptVersion: () => '1',
		getScriptSnapshot: (name) => ts.sys.fileExists(name) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(name)) : undefined,
		getCurrentDirectory: () => fileURLToPath(new URL('..', import.meta.url)),
		getCompilationSettings: () => ({ noLib: true, noResolve: true }),
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists: ts.sys.fileExists,
		readFile: ts.sys.readFile
	});
	const source = ts.sys.readFile(path);
	const hover = (text) => ts.displayPartsToString(service.getQuickInfoAtPosition(path, source.indexOf(text) + text.length)?.documentation);
	expect(hover('export function configure')).toContain('Configure client-side connection hooks.');
	expect(hover('export interface OfflineEntry')).toBe('An entry in the offline mutation queue.');
	service.dispose();
});
