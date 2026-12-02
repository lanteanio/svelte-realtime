import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	live,
	realtime,
	__register,
	_prepareHmr,
	_resetReplayRouting
} from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';

let seq = 0;

describe('real adapter WebSocket batch frame capture via ctx.publishBatched', () => {
	let server;
	const sockets = [];

	afterEach(async () => {
		for (const ws of sockets.splice(0)) {
			if (ws.readyState !== WebSocket.CLOSED) ws.close();
		}
		await server?.close();
		server = null;
		_prepareHmr();
		_resetReplayRouting();
		_resetTenantResolver();
	});

	const waitFor = async (pred) => {
		const end = Date.now() + 3000;
		while (!pred()) {
			if (Date.now() > end) throw new Error('Timed out waiting for WebSocket batch frame');
			await new Promise((r) => setTimeout(r, 5));
		}
	};

	it.each([null, 'blue'])('delivers a single native { type: "batch" } WebSocket frame in tenant %s', async (tenant) => {
		const id = ++seq;
		const boardTopic = `wire-board-${id}`;
		const activityTopic = `wire-activity-${id}`;
		const boardRoute = `wire/board-${id}`;
		const activityRoute = `wire/activity-${id}`;
		const rearrangeRoute = `wire/rearrange-${id}`;

		const hooks = realtime({ tenant: (user) => user?.org ?? null });
		__register(boardRoute, live.stream(boardTopic, async () => []));
		__register(activityRoute, live.stream(activityTopic, async () => []));
		__register(rearrangeRoute, live(async (ctx) => {
			ctx.publishBatched([
				{ topic: boardTopic, event: 'updated', data: { id: 1, x: 42 } },
				{ topic: activityTopic, event: 'added', data: { action: 'rearranged' } }
			], { compress: true });
			return 'ok';
		}));

		server = await createTestServer({
			handler: {
				...hooks,
				upgrade(req) {
					const org = new URL(req.url, 'http://localhost').searchParams.get('org');
					return { id: 'user-' + (org || 'null'), org: org || null };
				}
			}
		});

		const openSocket = async (org) => {
			const url = org ? `${server.wsUrl}?org=${org}` : server.wsUrl;
			const rawFrames = [];
			const ws = new WebSocket(url);
			sockets.push(ws);
			ws.addEventListener('message', ({ data }) => rawFrames.push(JSON.parse(data)));
			await new Promise((resolve, reject) => {
				ws.addEventListener('open', resolve, { once: true });
				ws.addEventListener('error', reject, { once: true });
			});
			ws.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
			return { ws, rawFrames };
		};

		const target = await openSocket(tenant);
		const bystander = await openSocket(tenant ? 'other' : 'blue');

		for (const conn of [target, bystander]) {
			conn.ws.send(JSON.stringify({ rpc: boardRoute, id: 'sub-board', args: [], stream: true }));
			conn.ws.send(JSON.stringify({ rpc: activityRoute, id: 'sub-act', args: [], stream: true }));
		}
		await waitFor(() =>
			target.rawFrames.some((f) => f.event === 'sub-board') &&
			target.rawFrames.some((f) => f.event === 'sub-act') &&
			bystander.rawFrames.some((f) => f.event === 'sub-board') &&
			bystander.rawFrames.some((f) => f.event === 'sub-act')
		);
		target.rawFrames.length = 0;
		bystander.rawFrames.length = 0;

		target.ws.send(JSON.stringify({ rpc: rearrangeRoute, id: 'go', args: [] }));
		await waitFor(() => target.rawFrames.some((f) => f.type === 'batch'));

		const batchFrame = target.rawFrames.find((f) => f.type === 'batch');
		const expectedPrefix = tenant ? `@t/${tenant}/` : '';
		expect(batchFrame.events.map((e) => ({ topic: e.topic, event: e.event, data: e.data }))).toEqual([
			{ topic: expectedPrefix + boardTopic, event: 'updated', data: { id: 1, x: 42 } },
			{ topic: expectedPrefix + activityTopic, event: 'added', data: { action: 'rearranged' } }
		]);
		await new Promise((r) => setTimeout(r, 30));
		expect(bystander.rawFrames.filter((f) => f.type === 'batch' || f.topic?.includes(boardTopic) || f.topic?.includes(activityTopic))).toEqual([]);
	});
});
