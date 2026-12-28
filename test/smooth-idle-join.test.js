import { fork } from 'node:child_process';
import { loadUws } from './helpers/uws.js';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const native = await loadUws();
const workers = [];
const clients = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, label, timeout = 5000) {
	const deadline = performance.now() + timeout;
	while (performance.now() < deadline) {
		const value = read();
		if (value) return value;
		await sleep(10);
	}
	throw new Error('Timed out waiting for ' + label);
}

function waitForBoth(field, label, timeout) {
	return until(() => {
		for (const worker of workers) {
			if (worker.failure) throw worker.failure;
			if (!worker.connected) throw new Error('Realtime instance ' + worker.pid + ' disconnected before ' + field);
		}
		return workers.every(worker => worker[field]);
	}, label, timeout);
}

// Fork and import outside the test clock. Neither server starts until both
// processes have loaded the requested authority.
const workerLoadTimeout = 90_000;
beforeEach(async ({ task }) => {
	for (const id of ['A', 'B']) {
		const worker = fork(new URL('./helpers/smooth-cluster-instance.js', import.meta.url),
			[id, task.meta.runtimeUrl || ''],
			{ execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
		workers.push(worker);
		worker.closed = new Promise(resolve => worker.once('close', (code, signal) => resolve({ code, signal })));
		worker.on('error', error => { worker.failure ??= error; });
		worker.stderr.on('data', data => {
			worker.stderrText = ((worker.stderrText || '') + data).slice(-8192);
			worker.failure ??= new Error(String(data));
		});
		worker.once('message', message => { worker.loaded = message.type === 'loaded'; });
	}
	await waitForBoth('loaded', 'both realtime imports', workerLoadTimeout);
}, workerLoadTimeout + 5000);

async function stop(worker) {
	if (!worker.ready) {
		// An incomplete start has no server to close over IPC.
		worker.kill('SIGKILL');
		await worker.closed;
		return;
	}
	let expired = false;
	const timer = setTimeout(() => { expired = true; worker.kill('SIGKILL'); }, 5000);
	try {
		const connected = worker.connected;
		if (connected) worker.send({ type: 'stop' });
		const { code, signal } = await worker.closed;
		if (expired) throw new Error('Realtime instance did not stop');
		if (!connected || code !== 0) {
			const details = worker.stderrText ? ': ' + worker.stderrText : '';
			throw new Error('Realtime instance ' + worker.pid + ' stopped unexpectedly (' + (signal ?? code) + ')' + details);
		}
	} finally {
		clearTimeout(timer);
	}
}

afterEach(async () => {
	for (const client of clients.splice(0)) client.ws.close();
	const results = await Promise.allSettled(workers.splice(0).map(stop));
	for (const result of results) if (result.status === 'rejected') throw result.reason;
});

async function pair(interest, options = {}) {
	const urls = [];
	urls.controls = new Set();
	urls.applied = [];
	urls.tickStates = [];
	const local = workers.slice();
	urls.workers = local;
	local.forEach((worker, i) => {
		worker.on('message', message => {
			if (message.type === 'ready') worker.ready = urls[i] = message.url;
			else if (message.type === 'controlled') urls.controls.add(message.id);
			else if (message.type === 'applied') urls.applied.push(message);
			else if (message.type === 'tickState') urls.tickStates.push(message);
			else if (message.type === 'relay' && local[1 - i].connected) local[1 - i].send(message);
		});
		worker.send({ interest, ...options });
	});
	await waitForBoth('ready', 'both realtime instances', 10000);
	return urls;
}

async function join(url) {
	const ws = new WebSocket(url);
	const messages = [];
	ws.addEventListener('message', event => messages.push(JSON.parse(event.data)));
	const client = { ws, messages, updates: key => messages.filter(m => m.topic === '__smooth:idle:room' && m.event === 'update' && m.data.key === key) };
	clients.push(client);
	await until(() => ws.readyState === WebSocket.OPEN, 'socket open');
	let sequence = 0;
	client.sync = async () => {
		const id = 's' + ++sequence;
		ws.send(JSON.stringify({ rpc: 'idle/shape/__smooth/sync', id, args: ['room'] }));
		const reply = await until(() => messages.find(m => m.topic === '__rpc' && m.event === id), 'smooth sync');
		expect(reply.data.error).toBeUndefined();
		return reply.data.data;
	};
	client.you = (await client.sync()).you;
	return client;
}

it.skipIf(!native).each([
	[false, false], [true, false], [false, true], [true, true]
])('announces idle local and remote joins to earlier non-owner subscribers (interest=%s, pre-v1 coordinator=%s)', async (interest, preV1) => {
	const [ownerUrl, edgeUrl] = await pair(interest, { preV1 });
	await join(ownerUrl); // Establish the owner before the first forwarded sync.
	const earlier = await join(edgeUrl);
	for (const url of [ownerUrl, edgeUrl]) {
		const later = await join(url);
		await until(() => earlier.updates(later.you).length > 0, 'idle later joiner on the earlier subscriber');
		expect(earlier.updates(later.you)[0].data.data).toEqual({ x: 0, y: 0 });
		expect(later.updates(later.you)).toEqual([]);
		// Rebinding the same entity is not another creation announcement.
		const count = earlier.updates(later.you).length;
		await later.sync();
		await sleep(60);
		expect(earlier.updates(later.you)).toHaveLength(count);
	}
}, 30000);

it.skipIf(!native)('keeps stalled and replacement owners from interleaving local or relayed frames', async () => {
	const pairState = await pair(false, { leaseMs: 250, reportApply: true });
	const old = await join(pairState[0]);
	const control = async (index, message) => {
		pairState.workers[index].send(message);
		await until(() => pairState.controls.has(message.id), message.type);
	};
	await control(0, { type: 'stall', ms: 1000, id: 'stall' });
	await control(1, { type: 'takeover', epoch: '2', id: 'takeover' });
	const next = await join(pairState[1]);
	old.ws.send(JSON.stringify({ rpc: 'idle/shape/__smooth/command', args: ['room', [{ id: 1, cmd: { dx: 7 } }]] }));
	next.ws.send(JSON.stringify({ rpc: 'idle/shape/__smooth/command', args: ['room', [{ id: 1, cmd: { dx: 10 } }]] }));
	await until(() => old.messages.some(message => message.event === 'ack' && message.data.state.x === 7), 'forwarded command acknowledgement');
	expect(pairState.applied.filter(message => message.instance === 'A')).toEqual([]);
	expect(pairState.applied.filter(message => message.dx === 7).map(message => message.instance)).toEqual(['B']);
	for (const worker of pairState.workers) worker.send({ type: 'relay', method: 'onBroadcast', args: [
		'__smooth:idle:room', 'update', { key: next.you, data: { x: 999, y: 0 } }, undefined, 900, 'A', '1'
	] });
	await sleep(80);
	for (const client of [old, next]) expect(client.updates(next.you).some(message => message.data.data.x === 999)).toBe(false);
}, 30000);

const budgetRuntime = process.env.REALTIME_SMOOTH_BUDGET_RUNTIME;
const budgetCase = { timeout: 30000, meta: { runtimeUrl: budgetRuntime && pathToFileURL(resolve(budgetRuntime)).href } };

for (const maxCommandsPerTick of [undefined, 1, 2]) it.skipIf(!native)('paces local and relayed command bursts on the owner (budget=' + maxCommandsPerTick + ')', budgetCase, async () => {
	const pairState = await pair(false, { reportStates: true, maxCommandsPerTick });
	const local = await join(pairState[0]);
	const remote = await join(pairState[1]);
	const send = (client, count) => client.ws.send(JSON.stringify({
		rpc: 'idle/shape/__smooth/command',
		args: ['room', Array.from({ length: count }, (_, index) => ({ id: index + 1, cmd: { dx: 1 } }))]
	}));
	const acks = client => client.messages.filter(message => message.topic === '__smooth:idle:room' && message.event === 'ack').map(message => message.data);
	send(local, 5);
	send(remote, 11);
	await until(() => acks(local).at(-1)?.id === 5 && acks(remote).at(-1)?.id === 11, 'both ordered command tails');
	for (const [client, count] of [[local, 5], [remote, 11]]) {
		const expected = maxCommandsPerTick === undefined ? [count]
			: Array.from({ length: Math.ceil(count / maxCommandsPerTick) }, (_, index) => Math.min(count, (index + 1) * maxCommandsPerTick));
		await until(() => pairState.tickStates.some(e => e.key === client.you && e.x === count), 'owner tick states');
		expect(pairState.tickStates.filter(e => e.key === client.you).map(e => e.x)).toEqual(expected);
		const ids = acks(client).map(ack => ack.id);
		expect(ids).toEqual(expected.filter(id => ids.includes(id)));
		expect(acks(client).map(ack => ack.state.x)).toEqual(ids);
	}
});

it.skipIf(!native)('keeps trusted server injections unpaced beside relayed client commands', budgetCase, async () => {
	const pairState = await pair(false, { maxCommandsPerTick: 1, injectAfterCommand: true });
	await join(pairState[0]);
	const remote = await join(pairState[1]);
	remote.ws.send(JSON.stringify({
		rpc: 'idle/shape/__smooth/command',
		args: ['room', [1, 2, 3].map(id => ({ id, cmd: { dx: 1 } }))]
	}));
	const acks = () => remote.messages.filter(message => message.event === 'ack').map(message => message.data);
	await until(() => acks().at(-1)?.id === 3, 'injected and client command states');
	await until(() => pairState.tickStates.some(e => e.key === remote.you && e.x === 303), 'injected authority tick states');
	const expected = [1, 302, 303];
	expect(pairState.tickStates.filter(e => e.key === remote.you).map(e => e.x)).toEqual(expected);
	const ids = acks().map(ack => ack.id);
	expect(ids).toEqual([1, 2, 3].filter(id => ids.includes(id)));
	expect(acks().map(ack => ack.state.x)).toEqual(ids.map(id => expected[id - 1]));
});

it.skipIf(!native)('keeps an owner alive and acknowledging after a relayed command makes apply throw', async () => {
	const pairState = await pair(false);
	const [ownerUrl, edgeUrl] = pairState;
	const local = await join(ownerUrl);
	const remote = await join(edgeUrl);
	const command = (client, id, cmd) => client.ws.send(JSON.stringify({ rpc: 'idle/shape/__smooth/command', args: ['room', [{ id, cmd }]] }));
	const acked = (client, id) => client.messages.find(message => message.topic === '__smooth:idle:room' && message.event === 'ack' && message.data.id === id);
	// The instance helper's apply reads command.dx, so a null command throws on the owner.
	command(remote, 1, null);
	await until(() => (pairState.workers[0].stderrText || '').includes('REALTIME-ERR-SMOOTH-DRAIN'), 'the contained failure on the owner');
	// Past the one-tick hold of the failing entity.
	await sleep(50);
	command(local, 1, { dx: 3 });
	expect((await until(() => acked(local, 1), 'owner acknowledgement after the failure')).data.state).toEqual({ x: 3, y: 0 });
	command(remote, 2, { dx: 5 });
	expect((await until(() => acked(remote, 2), 'relayed acknowledgement after the hold')).data.state).toEqual({ x: 5, y: 0 });
	expect(acked(remote, 1)).toBeUndefined();
	for (const worker of workers) expect(worker.exitCode).toBeNull();
}, 30000);
