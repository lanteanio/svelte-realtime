import { vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { _prepareHmr, _resetLifecycle, enableSignals, realtime } from '../../src/server.js';

/** What a test started. `stopAll` runs these newest first. */
export const cleanups = [];

export async function stopAll() {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	_prepareHmr();
	_resetLifecycle();
}

/** Serve the exports of a hooks file. */
export async function serve(handler) {
	const server = await createTestServer({ handler });
	cleanups.push(() => server.close());
	return server;
}

/** A server on which `?user=` and `?org=` of the socket URL sign the connection in. */
export function start(options) {
	const hooks = realtime({
		...options,
		upgrade({ url }) {
			const query = new URL(url, 'http://localhost').searchParams;
			return { id: query.get('user') ?? undefined, organization_id: query.get('org') ?? undefined, name: query.get('user') };
		}
	});
	return serve({
		...hooks,
		open(ws, ctx) {
			hooks.open(ws, ctx);
			if (ws.getUserData().id) enableSignals(ws);
		}
	});
}

/** A tab of its own: a fresh adapter client and a fresh realtime client. */
export async function openTab(server, user, org = 'o1') {
	vi.resetModules();
	const { connect } = await import('svelte-adapter-uws/client');
	const client = await import('../../src/client.js');
	const connection = connect({ url: `${server.wsUrl}?user=${user}&org=${org}` });
	cleanups.push(() => connection.close());
	const watch = (store) => {
		const seen = { value: undefined };
		cleanups.push(store.subscribe((value) => { seen.value = value; }));
		return seen;
	};
	return { ...client, watch, disconnect: () => connection.close() };
}
