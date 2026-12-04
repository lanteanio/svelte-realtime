// Exercise both sides of the client queue guard. The bundle-size tests
// separately pin how the Vite transform folds that guard out.
import { afterEach, describe, expect, it, vi } from 'vitest';

let statusCallbacks;
let sendQueued;
let send;

async function loadClient(flag) {
	vi.resetModules();
	if (flag === undefined) delete globalThis.__SVELTE_REALTIME_OFFLINE__;
	else globalThis.__SVELTE_REALTIME_OFFLINE__ = flag;
	statusCallbacks = new Set();
	sendQueued = vi.fn();
	send = vi.fn();
	const store = (value) => ({ subscribe: (fn) => { fn(value); return () => {}; } });
	const adapter = {
		connect: vi.fn(() => ({ send: (frame) => send(frame), sendQueued: (frame) => sendQueued(frame), bufferedAmount: 0, on: adapter.on, status: adapter.status, failure: store(null), denials: store(null), onRequest: () => () => {} })),
		setTopicManaged: () => {},
		on: () => ({ subscribe: () => () => {} }),
		onDerived: () => ({ subscribe: () => () => {} }),
		// Read the current test's set and stubs at call time, as offline.test.js
		// does: the mock registry can hand a later load an earlier mock object.
		status: { subscribe: (fn) => { statusCallbacks.add(fn); fn('open'); return () => statusCallbacks.delete(fn); } },
		failure: store(null),
		denials: store(null),
		onRequest: () => () => {}
	};
	vi.doMock('svelte-adapter-uws/client', () => adapter);
	const client = await import('../src/client.js');
	client._resetOffline();
	return client;
}

const setStatus = (status) => { for (const fn of [...statusCallbacks]) fn(status); };
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Turn the event loop until `cond()` holds, or give up after `rounds` turns. */
async function until(cond, rounds = 50) { for (let i = 0; i < rounds && !cond(); i++) await turn(); }
const pending = (client) => { let n; client.pendingMutations.subscribe((v) => { n = v; })(); return n; };

afterEach(() => {
	delete globalThis.__SVELTE_REALTIME_OFFLINE__;
	vi.resetModules();
});

describe('client built without the offline queue', () => {
	it('refuses offline options and names the plugin option that keeps the queue', async () => {
		const client = await loadClient(false);
		client.configure({ timeout: 1234 });
		expect(() => client.configure({ offline: { queue: true } })).toThrow(/built without the offline queue.*realtime\(\{ offline: true \}\)/);
		const { clientState } = await import('../src/client/internal-state.js');
		expect(clientState.config).toEqual({ timeout: 1234 });
	});

	// Without offline options a client built without the queue must behave
	// exactly like one that has it: the same frames, hooks, settlements and
	// counts at every step of a disconnect and reconnect.
	it('behaves exactly like a client with the queue when no offline options are set', async () => {
		const sent = () => [...send.mock.calls, ...sendQueued.mock.calls].map(([frame]) => frame.rpc).join(',');
		// The call timeout outlasts the scenario, so only connection events
		// settle calls and the trace never depends on how fast a run is.
		const reach = async (cond) => { await until(cond); expect(cond()).toBe(true); };
		const scenario = async (flag) => {
			const client = await loadClient(flag);
			const trace = [];
			const settle = (name, call) => call.then(() => trace.push(name + ' resolved'), (error) => trace.push(name + ' rejected ' + (error?.code ?? error?.message)));
			client.configure({ timeout: 60000, onConnect: () => trace.push('connect'), onDisconnect: () => trace.push('disconnect') });
			settle('open call', client.__rpc('todos/list')());
			await reach(() => sent() !== '');
			trace.push('sent ' + sent(), 'pending ' + pending(client));
			setStatus('disconnected');
			await reach(() => trace.some((entry) => entry.startsWith('open call')));
			settle('offline call', client.__rpc('todos/add')('milk'));
			for (let i = 0; i < 5; i++) await turn();
			trace.push('sent ' + sent(), 'pending ' + pending(client));
			setStatus('open');
			await reach(() => sent().includes('todos/add'));
			for (let i = 0; i < 5; i++) await turn();
			trace.push('sent ' + sent(), 'pending ' + pending(client));
			setStatus('failed');
			await reach(() => trace.some((entry) => entry.startsWith('offline call')));
			await settle('terminal call', client.__rpc('todos/clear')());
			trace.push('sent ' + sent(), 'pending ' + pending(client));
			return trace;
		};
		const withoutQueue = await scenario(false);
		const withQueue = await scenario(undefined);
		expect(withoutQueue).toEqual(withQueue);
		expect(withQueue).toEqual(['sent todos/list', 'pending 0', 'disconnect', 'open call rejected DISCONNECTED', 'sent todos/list', 'pending 0', 'connect', 'sent todos/list,todos/add', 'pending 0', 'disconnect', 'offline call rejected CONNECTION_CLOSED', 'terminal call rejected CONNECTION_CLOSED', 'sent todos/list,todos/add', 'pending 0']);
	});

	it('keeps the queue when the build does not define the flag', async () => {
		const client = await loadClient(undefined);
		client.configure({ offline: { queue: true } });
		setStatus('disconnected');
		client.__rpc('todos/add')('milk').catch(() => {});
		await until(() => pending(client) === 1);
		expect(pending(client)).toBe(1);
	});

	it('keeps the queue when the flag is true', async () => {
		const client = await loadClient(true);
		client.configure({ offline: { queue: true } });
		setStatus('disconnected');
		client.__rpc('todos/add')('milk').catch(() => {});
		await until(() => pending(client) === 1);
		expect(pending(client)).toBe(1);
	});
});
