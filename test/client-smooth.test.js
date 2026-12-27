// Runtime tests for the SmoothEntity rune's onEvent fan-out. SmoothEntity is a
// Svelte 5 rune class, so it is compiled with compileModule and imported - the
// same probe harness multiplayer.test.js uses. Its imports (the shared health
// flag from `./client/health.js` and the smooth devtools registrar from
// `./client/devtools-instrument.js`) are repointed to local stubs so the probe
// does not drag in the whole browser client. The generated factory exercises a
// real adapter channel. Smaller lifecycle tests drive the callbacks directly.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { compileModule } from 'svelte/compiler';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { _generateTypeDeclarations } from '../src/vite/codegen-types.js';

const SHIPPED_RUNE_PATH = resolve(import.meta.dirname, '../src/client-smooth.svelte.js');
const runeProbeRoot = resolve(import.meta.dirname, '__smooth_rune__');
const runeProbeDirs = [];
let runeProbeCounter = 0;

/** Compile the shipped SmoothEntity rune with its health import stubbed,
 * import it, and return the class. */
async function loadSmoothModule() {
	mkdirSync(runeProbeRoot, { recursive: true });
	const probeDir = mkdtempSync(resolve(runeProbeRoot, 'probe-'));
	runeProbeDirs.push(probeDir);

	// Stub the imports so the probe does not pull in the browser connection module
	// or the devtools instrument: the shared degraded-health flag (`./client/health.js`)
	// and the smooth devtools registrar (`./client/devtools-instrument.js`), the
	// latter a no-op that returns a no-op unregister.
	mkdirSync(resolve(probeDir, 'client'));
	writeFileSync(resolve(probeDir, 'client', 'health.js'), 'export function _setSmoothDegraded(v) { (globalThis.__degradedCalls ??= []).push(v); }\n');
	writeFileSync(resolve(probeDir, 'client', 'devtools-instrument.js'), 'export function _devtoolsSmoothRegister() { return () => {}; }\n');

	const source = readFileSync(SHIPPED_RUNE_PATH, 'utf8');
	const { js } = compileModule(source, { filename: 'client-smooth.svelte.js', generate: 'client' });
	const out = resolve(probeDir, 'client-smooth.js');
	writeFileSync(out, js.code.replace(/'\.\/(client-runtime|client\/smooth-cell-keys)\.js'/g,
		(_, name) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../src', name + '.js')).href)));

	return import(pathToFileURL(out).href + '?t=' + ++runeProbeCounter);
}

async function loadSmoothEntity() {
	return (await loadSmoothModule()).SmoothEntity;
}

/** A mock adapter smooth channel capturing the rune's single onEvent consumer. */
function mockChannel() {
	const ch = {
		predicted: { x: 0, y: 0 },
		self: 'me',
		fire: null,
		frame: null,
		overflow: null,
		stall: null,
		destroyed: false,
		onFrame(cb) {
			ch.frame = cb;
		},
		onOverflow(cb) {
			ch.overflow = cb;
		},
		onStall(cb) {
			ch.stall = cb;
		},
		onEvent(cb) {
			ch.fire = cb;
		},
		command: () => 0,
		now: () => 0,
		resync() {},
		shots: [],
		shoot(cmd, options) {
			ch.shots.push({ cmd, options });
		},
		destroy() {
			ch.destroyed = true;
		}
	};
	return ch;
}

// The freshness tag the adapter attaches to each remote frame state; Symbol.for
// so it matches the rune's key without importing the adapter.
const SMOOTH_FRESHNESS = Symbol.for('svelte-adapter-uws.smooth.freshness');

// The adapter connection-status store emits 'open' on connect (never
// 'connected' - the vocabulary the earlier center-resend bug checked).
const statusStore = { subscribe: (fn) => (fn('open'), () => {}) };

// Execute the generated namespace with an in-memory RPC transport. The channel,
// generated factory and compiled rune are the same ones a component receives.
function boardSource() {
	const dir = resolve(runeProbeDirs.at(-1), 'live');
	mkdirSync(dir);
	const file = resolve(dir, 'board.js');
	writeFileSync(file, `// realtime-allow-public
import { live } from 'svelte-realtime/server';
export const shape = live.smooth({ topic: (ctx, id) => 'shape:' + id, apply, initial: { x: 0, y: 0 }, topicArgs: 1 });
`);
	return { file, dir };
}

function generatedFactory(createSmoothView, adapter, status, rpc, network = {}, events = undefined) {
	const { file } = boardSource();
	const code = _generateClientStubs(file, 'board', 'src/live');
	const executable = code.replace(/^(?:import |export \{).*;$/gm, '').replace(/^export const /gm, 'const ').replaceAll('import.meta.hot', 'undefined');
	return new Function('__rpc', '$smoothStatus', '__events', '$createSmoothView', '$smoothAdapter', '$bindIngress', '$connect', executable + '\nreturn shape;')(
		rpc, status, events, createSmoothView, adapter, network.bindIngress, network.connect
	);
}

// Drive the generated transport independently of an adapter's prediction clock.
// The spies observe ownership and binding decisions before codec compression.
async function commandFixture() {
	const { createSmoothView } = await loadSmoothModule();
	const phases = new Set(), listeners = new Set();
	const store = (set, initial) => ({ subscribe(fn) { set.add(fn); fn(initial); return () => set.delete(fn); } });
	const sync = vi.fn(async () => ({ commandIngress: 2 }));
	const send = vi.fn();
	const rpc = path => path.endsWith('/sync') ? sync : { fireAndForget: (...args) => send(path, ...args) };
	const bindings = [], encoders = [], transports = [];
	const network = {
		connect: () => ({ bufferedAmount: 0 }),
		bindIngress(kind, target) {
			const binding = { kind, target, send: vi.fn(() => true), live: vi.fn(() => true), dispose: vi.fn() };
			bindings.push(binding);
			return binding;
		}
	};
	const adapter = {
		SMOOTH_COMMAND_V2_CAP: 'smooth.command:2',
		createSmoothChannel({ transport }) { transports.push(transport); return mockChannel(); },
		createCommandBundler(opts) {
			const encoder = {
				opts, acknowledge: vi.fn(), reset: vi.fn(), destroy: vi.fn(), push: vi.fn(),
				flush: () => opts.send('batch', 2),
				sendCenter: (x, y) => opts.send([x, y], 2),
				sendCenterClear: () => opts.send(null, 2),
				sendAction: ({ data }) => opts.send({ data }, 2)
			};
			encoders.push(encoder);
			return encoder;
		}
	};
	const shape = generatedFactory(createSmoothView, adapter, store(phases, 'open'), rpc, network, store(listeners, null));
	return {
		adapter, sync, send, bindings, encoders, transports, listeners, phases,
		mount: (binaryCommands = { version: 2 }) => shape.smooth('arena', { binaryCommands }),
		ack(binding, id) { listeners.forEach(fn => fn({ topic: '__smoothIngress', event: 'ack', data: { binding, id } })); },
		phase(value) { phases.forEach(fn => fn(value)); }
	};
}

describe('SmoothEntity generated views and event delivery', () => {
	afterEach(() => {
		for (const dir of runeProbeDirs) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		runeProbeDirs.length = 0;
		if (existsSync(runeProbeRoot) && readdirSync(runeProbeRoot).length === 0) {
			rmSync(runeProbeRoot, { recursive: true, force: true });
		}
	});

	it('drives the real channel through the generated pull factory and remounts with one reactive driver', async () => {
		const { createSmoothView } = await loadSmoothModule();
		const { createTestServer } = await import('svelte-adapter-uws/testing');
		const { connect, status } = await import('svelte-adapter-uws/client');
		const adapter = await import('svelte-adapter-uws/plugins/smooth/client');
		const peer = { x: 10, y: 20, hp: 75 };
		const send = vi.fn();
		const sync = vi.fn(async room => ({ topic: room, t: Date.now(), you: 'me', states: [{ key: 'other', state: peer }] }));
		const rpc = path => path.endsWith('/sync') ? sync : { fireAndForget: (...args) => send(path, ...args) };
		const shape = generatedFactory(createSmoothView, adapter, status, rpc);
		const server = await createTestServer({ handler: {} });
		const schedule = vi.fn(() => 1);
		const cancel = vi.fn();
		vi.stubGlobal('requestAnimationFrame', schedule);
		vi.stubGlobal('cancelAnimationFrame', cancel);
		const opts = { initial: { x: 1, y: 2 }, apply: (state, cmd) => ({ ...state, x: state.x + cmd.dx }) };
		let view, connection;
		try {
			connection = connect({ url: server.wsUrl });
			view = shape.smooth('arena', { ...opts, mode: 'pull' });
			expect('local' in view || 'remote' in view || 'freshness' in view).toBe(false);
			await vi.waitFor(() => expect(view.self).toBe('me'));
			const identity = sync.mock.calls[0][1];
			expect(sync).toHaveBeenCalledWith('arena', { __smoothView: expect.any(String) });
			const visitor = vi.fn();
			const frame = view.sample();
			const local = frame.local;
			expect(frame.remoteCount).toBe(1);
			view.forEachRemote(visitor);
			expect(visitor.mock.calls[0].slice(0, 3)).toEqual(['other', 10, 20]);
			expect(visitor.mock.calls[0][3]).toBe(peer);
			view.command({ dx: 4 });
			expect(send).not.toHaveBeenCalled();
			expect(view.sample(visitor)).toBe(frame);
			expect(frame.local).toBe(local);
			expect(local.state.x).toBe(5);
			expect(visitor).toHaveBeenCalledTimes(2);
			expect(send).toHaveBeenCalledWith('board/shape/__smooth/command', 'arena', [expect.objectContaining({ cmd: { dx: 4 } })], identity);
			expect(schedule).not.toHaveBeenCalled();
			view.destroy();
			expect(frame.remoteCount).toBe(0);
			expect(local.state).toBeNull();
			view.forEachRemote(visitor);
			expect(visitor).toHaveBeenCalledTimes(2);

			// A remount on an already-open socket races the initial async sync.
			// The first local frame can be dirty before the server record exists.
			send.mockClear();
			view = shape.smooth('arena', { ...opts, mode: 'pull' });
			view.reportCenter(8, 9);
			view.sample();
			expect(send).not.toHaveBeenCalled();
			await vi.waitFor(() => expect(view.self).toBe('me'));
			view.sample();
			view.sample();
			expect(send.mock.calls).toEqual([['board/shape/__smooth/center', 'arena', { x: 8, y: 9 }, sync.mock.calls.at(-1)[1]]]);
			expect(sync.mock.calls.at(-1)[1].__smoothView).not.toBe(identity.__smoothView);
			expect(schedule).not.toHaveBeenCalled();
			view.destroy();

			send.mockClear();
			view = shape.smooth('arena', opts);
			expect(schedule).toHaveBeenCalledTimes(1);
			view.reportCenter(3, 5);
			expect(send).not.toHaveBeenCalled();
			await vi.waitFor(() => expect(view.self).toBe('me'));
			expect('sample' in view || 'forEachRemote' in view).toBe(false);
			schedule.mock.calls[0][0]();
			expect(send.mock.calls).toEqual([['board/shape/__smooth/center', 'arena', { x: 3, y: 5 }, sync.mock.calls.at(-1)[1]]]);
			expect(view.local.x).toBe(1);
			expect(view.remote.get('other')).toMatchObject(peer);
			const frames = schedule.mock.calls.length;
			view.destroy();
			// An adapter whose channels share a frame lets the last one run empty.
			if (!cancel.mock.calls.length) schedule.mock.calls.at(-1)[0]();
			expect(schedule).toHaveBeenCalledTimes(frames);
		} finally {
			view?.destroy();
			connection?.close();
			vi.unstubAllGlobals();
			await server.close();
		}
	});

	it('releases incompatible channels before registering a frame consumer', async () => {
		const { createSmoothView } = await loadSmoothModule();
		const ch = mockChannel();
		const shape = generatedFactory(createSmoothView, { createSmoothChannel: () => ch }, statusStore, () => ({}));
		expect(() => shape.smooth({ mode: 'pull' })).toThrow(/sample.*forEachRemote/);
		expect(ch.destroyed).toBe(true);
		expect(ch.frame).toBeNull();
	});

	it('confirms only the last committed send for this view and socket binding', async () => {
		const f = await commandFixture();
		const a = f.mount({ version: 2, redundantCommands: 2 }), b = f.mount();
		const [first, second] = f.transports;
		try {
			await first.sync();
			await second.sync();
			const [ba, bb] = f.bindings;
			const [ea, eb] = f.encoders;
			expect(ea.opts.redundantCommands).toBe(2);
			expect(ba.kind).toBe('smooth.command:2');
			expect(ba.target).toEqual({ path: 'board/shape/__smooth/command', room: ['arena'], view: expect.any(String), binding: expect.any(String) });
			expect(f.sync).toHaveBeenCalledWith('arena', { __smoothView: ba.target.view, commandIngress: 2 });
			expect(bb.target.binding).not.toBe(ba.target.binding);
			expect(bb.target.view).not.toBe(ba.target.view);
			first.sendCommand([{ id: 1, cmd: 'a' }, { id: 2, cmd: 'b' }]);
			second.sendCommand([{ id: 2, cmd: 'c' }]);
			expect(ea.push.mock.calls).toEqual([[1, 'a'], [2, 'b']]);
			expect(ba.send).toHaveBeenCalledWith(2, 'batch', { volatile: false });
			f.ack(bb.target.binding, 2);
			f.ack(ba.target.binding, 1);
			expect(ea.acknowledge).not.toHaveBeenCalled();
			expect(eb.acknowledge).toHaveBeenCalledWith(2);
			first.sendCommand([{ id: 3, cmd: 'd' }]);
			f.ack(ba.target.binding, 2);
			f.ack(ba.target.binding, 3);
			f.ack(ba.target.binding, 3);
			expect(ea.acknowledge.mock.calls).toEqual([[3]]);
			ba.send.mockReturnValueOnce(false);
			first.sendCommand([{ id: 4, cmd: 'e' }]);
			expect(f.send).toHaveBeenCalledWith('board/shape/__smooth/command', 'arena', [{ id: 4, cmd: 'e' }], { __smoothView: ba.target.view });
			f.ack(ba.target.binding, 4);
			first.sendCommand([{ id: 5, cmd: 'f' }]);
			f.phase('disconnected');
			expect(ba.dispose).toHaveBeenCalledOnce();
			f.phase('open');
			await first.sync();
			const rebound = f.bindings[2];
			expect(rebound.target.binding).not.toBe(ba.target.binding);
			expect(rebound.target.view).toBe(ba.target.view);
			first.sendCommand([{ id: 6, cmd: 'g' }]);
			f.ack(ba.target.binding, 6);
			f.ack(rebound.target.binding, 6);
			expect(ea.acknowledge.mock.calls).toEqual([[3], [6]]);
			a.reportCenter(1, 2);
			a.clearCenter();
			a.sendAction({ type: 'select' });
			expect(rebound.send.mock.calls.map(call => call[1])).toEqual(['batch', [1, 2], null, { data: { type: 'select' } }]);
		} finally { a.destroy(); b.destroy(); }
		expect(f.listeners.size + f.phases.size).toBe(0);
		for (const encoder of f.encoders) expect(encoder.destroy).toHaveBeenCalledOnce();
	});

	it('keeps v1 opt-in and uses JSON when v2 is absent, refused or not negotiated', async () => {
		const f = await commandFixture();
		const legacy = f.mount(true);
		await f.transports[0].sync();
		expect(f.transports[0].ingress).toEqual({
			path: 'board/shape/__smooth/command', room: ['arena'], view: f.sync.mock.calls[0][1].__smoothView
		});
		legacy.destroy();
		for (const basis of [{}, { commandIngress: 1 }]) {
			const view = f.mount();
			f.sync.mockResolvedValueOnce(basis);
			const transport = f.transports.at(-1);
			await transport.sync();
			expect(transport.ingress).toBeUndefined();
			transport.sendCommand([{ id: 1, cmd: 'a' }]);
			view.reportCenter(1, 2);
			view.sendAction({ type: 'select' });
			const identity = { __smoothView: f.sync.mock.calls.at(-1)[1].__smoothView };
			expect(f.send.mock.calls.slice(-3)).toEqual([
				['board/shape/__smooth/command', 'arena', [{ id: 1, cmd: 'a' }], identity],
				['board/shape/__smooth/center', 'arena', { x: 1, y: 2 }, identity],
				['board/shape/__smooth/action', 'arena', { type: 'select' }, identity]
			]);
			view.destroy();
		}
		delete f.adapter.createCommandBundler;
		const old = f.mount();
		await f.transports.at(-1).sync();
		expect(f.sync.mock.calls.at(-1)[1]).not.toHaveProperty('commandIngress');
		old.sendAction(7);
		old.destroy();
		old.sendAction(8);
		expect(f.send).toHaveBeenLastCalledWith('board/shape/__smooth/action', 'arena', 7, f.sync.mock.calls.at(-1)[1]);
		expect(f.bindings).toEqual([]);
	});

	it('drives the installed command encoder through the generated pull view across lost receipts and remount', async () => {
		const { createSmoothView } = await loadSmoothModule();
		const { createTestServer } = await import('svelte-adapter-uws/testing');
		const { connect, status } = await import('svelte-adapter-uws/client');
		const adapter = await import('svelte-adapter-uws/plugins/smooth/client');
		const frames = [], listeners = new Set(), targets = [];
		const events = { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
		const network = {
			connect,
			bindIngress(kind, target) {
				targets.push(target);
				return {
					live: () => true, dispose() {},
					send(version, bytes) { frames.push({ kind, version, bytes }); return true; }
				};
			}
		};
		const fallback = vi.fn();
		const sync = vi.fn(async () => ({ topic: 'board', you: 'me', t: Date.now(), states: [], commandIngress: 2 }));
		const rpc = path => path.endsWith('/sync') ? sync : { fireAndForget: (...args) => fallback(path, ...args) };
		const shape = generatedFactory(createSmoothView, adapter, status, rpc, network, events);
		const mount = () => shape.smooth('board', {
			mode: 'pull', binaryCommands: { version: 2 }, cmdRate: 0, windowCap: 256,
			initial: { x: 0, y: 0 }, apply: state => ({ ...state, x: state.x + 1 })
		});
		const ack = (binding, id) => listeners.forEach(fn => fn({ topic: '__smoothIngress', event: 'ack', data: { binding, id } }));
		const server = await createTestServer({ handler: {} });
		let view, connection;
		try {
			connection = connect({ url: server.wsUrl });
			view = mount();
			await vi.waitFor(() => expect(view.self).toBe('me'));
			for (let i = 1; i <= 200; i++) expect(view.command({ index: i })).toBe(i);
			expect(view.sample().local.state.x).toBe(200);
			if (typeof adapter.CMD_OP_ACTION !== 'number') {
				// Earlier adapters also export a bundler, but cannot confirm sends.
				expect(targets).toEqual([]);
				expect(fallback.mock.calls[0][2]).toHaveLength(200);
				view.sendAction({ type: 'select' });
				expect(fallback).toHaveBeenLastCalledWith('board/shape/__smooth/action', 'board', { type: 'select' }, sync.mock.calls[0][1]);
				return;
			}
			expect(frames).toHaveLength(1);
			expect(frames[0]).toMatchObject({ kind: 'smooth.command:2', version: 2 });
			const absolute = () => Boolean(frames.at(-1).bytes[1] & adapter.CMD_FLAG_ABSOLUTE);
			expect(absolute()).toBe(true);
			const first = targets[0];
			ack(first.binding, 200);
			view.command({ index: 201 });
			view.sample();
			expect(absolute()).toBe(false);
			// A send accepted locally but shed before server decode has no receipt.
			view.command({ index: 202 });
			view.sample();
			expect(absolute()).toBe(true);
			ack(first.binding, 201);
			view.command({ index: 203 });
			view.sample();
			expect(absolute()).toBe(true);
			view.destroy();
			view = mount();
			await vi.waitFor(() => expect(view.self).toBe('me'));
			expect(targets[1].view).not.toBe(first.view);
			expect(view.command({ index: 1 })).toBe(1);
			view.sample();
			ack(first.binding, 1);
			view.command({ index: 2 });
			view.sample();
			expect(absolute()).toBe(true);
			view.sendAction({ type: 'select' });
			expect(frames.at(-1).bytes[0]).toBe(adapter.CMD_OP_ACTION);
			expect(fallback).not.toHaveBeenCalled();
		} finally {
			view?.destroy();
			connection?.close();
			await server.close();
		}
	});

	it.each([
		['attested pull', false, { version: 2 }],
		['v1 without attestation', true, true],
		['v2 without attestation', true, { version: 2 }]
	])('routes generated commands and actions across a socket remount (%s)', async (_, drop, binaryCommands) => {
		const { createSmoothView } = await loadSmoothModule();
		const { createTestServer } = await import('svelte-adapter-uws/testing');
		const runtime = await import('svelte-adapter-uws/plugins/smooth');
		const adapter = await import('svelte-adapter-uws/plugins/smooth/client');
		const network = await import('svelte-adapter-uws/client');
		const client = await import('../src/client.js');
		const api = await import('../src/server.js');
		const applied = [], actions = [], receipts = [], bindings = [], frames = [];
		const hooks = api.realtime();
		const server = await createTestServer({ handler: {
			...hooks, upgrade: () => ({ id: 'alice' }),
			...(drop && { open(ws, { platform }) { hooks.open(ws, { platform }); } })
		} });
		const sent = vi.spyOn(WebSocket.prototype, 'send');
		const wait = check => vi.waitFor(check, { timeout: 5000, interval: 10 });
		const v2 = !drop && typeof adapter.CMD_OP_ACTION === 'number' && typeof runtime.CMD_OP_ACTION === 'number';
		let view, connection, stop;
		try {
			api._setSmoothRuntime(runtime);
			const shape = api.live.smooth({
				topic: (ctx, room) => 'board:' + room, topicArgs: 1, tickMs: 20,
				initial: { x: 0, y: 0 },
				apply(state, cmd) { applied.push(cmd.index); return { ...state, x: state.x + 1 }; },
				onAction(ctx, data, room) { actions.push({ room, data }); }
			});
			for (const op of ['Sync', 'Command', 'Action', 'Center']) {
				api.__register('board/shape/__smooth/' + op.toLowerCase(), shape['__smooth' + op], 'board');
			}
			connection = network.connect({ url: server.wsUrl });
			stop = client.__events.subscribe(event => {
				if (event?.topic === '__smoothIngress' && event.event === 'ack') receipts.push(event.data);
			});
			const observed = {
				connect: network.connect,
				bindIngress(kind, target) {
					const handle = network.bindIngress(kind, target);
					bindings.push(handle);
					return { ...handle, send(version, bytes, opts) {
						frames.push(bytes);
						return handle.send(version, bytes, opts);
					} };
				}
			};
			const factory = generatedFactory(createSmoothView, adapter, client.status, client.__rpc, observed, client.__events);
			const mount = async () => {
				view = factory.smooth('arena', {
					...(!drop && { mode: 'pull' }), binaryCommands, cmdRate: 0,
					initial: { x: 0, y: 0 }, apply: state => ({ ...state, x: state.x + 1 })
				});
				await wait(() => expect(view.self).toBeTruthy());
				if (v2) await wait(() => expect(bindings.at(-1)?.live()).toBe(true));
			};
			await mount();
			expect(view.command({ index: 1 })).toBe(1);
			if (!drop) view.sample();
			await wait(() => expect(applied).toEqual([1]));
			if (v2) await wait(() => expect(receipts[0]?.id).toBe(1));
			expect(view.command({ index: 2 })).toBe(2);
			if (!drop) view.sample();
			view.sendAction({ type: 'select' });
			await wait(() => expect(applied).toEqual([1, 2]));
			await wait(() => expect(actions).toEqual([{ room: 'arena', data: { type: 'select' } }]));
			view.destroy();
			await mount();
			expect(view.command({ index: 3 })).toBe(1);
			if (!drop) view.sample();
			await wait(() => expect(applied).toEqual([1, 2, 3]));
			if (v2) {
				await wait(() => expect(receipts.map(r => r.id)).toEqual([1, 2, 1]));
				expect(receipts[0].binding).not.toBe(receipts[2].binding);
				expect(frames[0][1] & adapter.CMD_FLAG_ABSOLUTE).toBeTruthy();
				expect(frames[1][1] & adapter.CMD_FLAG_ABSOLUTE).toBe(0);
				expect(frames[2][0]).toBe(adapter.CMD_OP_ACTION);
				expect(frames[3][1] & adapter.CMD_FLAG_ABSOLUTE).toBeTruthy();
			} else expect(frames).toEqual([]);
			if (drop) {
				const commands = sent.mock.calls.map(([payload]) => payload)
					.filter(payload => typeof payload === 'string').map(payload => JSON.parse(payload))
					.filter(frame => frame.rpc === 'board/shape/__smooth/command');
				expect(commands.flatMap(frame => frame.args[1].map(item => item.cmd.index))).toEqual([1, 2, 3]);
				expect(receipts).toEqual([]);
			}
		} finally {
			sent.mockRestore();
			view?.destroy();
			stop?.();
			connection?.close();
			await server.close();
			api._resetSmooth();
			api._setSmoothRuntime(null);
		}
	}, 20000);

	it('restores a pull center once after resync and drops pending reports across disposal and remount', async () => {
		const { createSmoothView } = await loadSmoothModule();
		const listeners = new Set();
		const status = { subscribe(fn) { listeners.add(fn); fn('open'); return () => listeners.delete(fn); } };
		const emit = value => listeners.forEach(fn => fn(value));
		const send = vi.fn();
		const frame = { changed: false };
		const channel = () => ({ ...mockChannel(), sample: () => frame, forEachRemote() {} });
		const shape = generatedFactory(createSmoothView, { createSmoothChannel: channel }, status, () => ({ fireAndForget: send }));
		const mount = () => shape.smooth('arena', { mode: 'pull', center: { minIntervalMs: 100 } });
		vi.useFakeTimers();
		let view;
		try {
			view = mount();
			view.reportCenter(1, 2);
			view.reportCenter(3, 4);
			emit('disconnected');
			emit('open');
			view.sample();
			expect(send).toHaveBeenCalledTimes(1);
			frame.changed = true;
			view.sample();
			view.sample();
			const identity = { __smoothView: expect.any(String) };
			expect(send.mock.calls).toEqual([['arena', { x: 1, y: 2 }, identity], ['arena', { x: 3, y: 4 }, identity]]);
			view.reportCenter(5, 6);
			emit('disconnected');
			view.destroy();
			expect(listeners.size).toBe(0);
			emit('open');
			view.sample();
			view = mount();
			view.reportCenter(3, 4);
			vi.advanceTimersByTime(200);
			expect(send.mock.calls.slice(2)).toEqual([['arena', { x: 3, y: 4 }, identity]]);
		} finally { view?.destroy(); vi.useRealTimers(); }
	});

	it('selects separate push and pull surfaces in strict generated consumer types', async () => {
		const ts = await import('typescript');
		await loadSmoothEntity();
		const { dir } = boardSource();
		const declarations = resolve(dir, 'live.d.ts');
		const consumer = resolve(dir, 'app.ts');
		writeFileSync(declarations, _generateTypeDeclarations(dir, 'src/live'));
		writeFileSync(consumer, `
import { shape } from '$live/board';
import { SmoothEntity, type SmoothSample, type SmoothOptions } from 'svelte-realtime/smooth';
const initial = { x: 0 };
const opts = { initial, apply: (state: typeof initial) => state };
const push = shape.smooth('room', opts);
push.local.x.toFixed();
push.sendAction({ type: 'select', index: 4 });
shape.smooth('room', { ...opts, binaryCommands: true });
shape.smooth('room', { ...opts, cmdRate: 15, binaryCommands: { version: 2, redundantCommands: 2 } }).sendAction('select');
// @ts-expect-error unknown binary command version
shape.smooth('room', { ...opts, binaryCommands: { version: 3 } });
// @ts-expect-error redundancy is a count
shape.smooth('room', { ...opts, binaryCommands: { version: 2, redundantCommands: 'yes' } });
// @ts-expect-error a push consumer already owns frame advancement
push.sample();
// @ts-expect-error no remote visitor on a reactive view
shape.smooth({ ...opts, mode: 'push' }).forEachRemote(() => {});
const pull = shape.smooth(7, { ...opts, mode: 'pull' });
pull.sendAction({ type: 'select' });
const frame: SmoothSample<typeof initial> = pull.sample();
pull.forEachRemote((key, x, y, state, freshness) => [key.toUpperCase(), x + y, state.x, freshness]);
// @ts-expect-error borrowed sample coordinates are read-only
frame.local.x = 2;
// @ts-expect-error the state is cleared on disposal
frame.local.state.x;
// @ts-expect-error local snapshots are push-only
pull.local.x;
// @ts-expect-error no reactive map in pull mode
pull.remote.get('peer');
// @ts-expect-error unknown literal mode
shape.smooth({ ...opts, mode: 'sometimes' });
const widened = { ...opts, mode: 'pull' };
const unknownMode = shape.smooth(widened);
if ('sample' in unknownMode) unknownMode.sample();
declare const configured: SmoothOptions;
shape.smooth(configured).destroy();
declare const channel: any;
// @ts-expect-error direct pull construction also excludes snapshots
SmoothEntity.pull(channel).local;
// @ts-expect-error push constructor does not expose a second frame driver
new SmoothEntity(channel).sample();
`);
		const program = ts.createProgram([declarations, consumer], {
			strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler
		});
		expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, ' '))).toEqual([]);
	}, 30_000);

	it('registers ONE channel consumer and fans out to every subscriber, passing the event through unchanged', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		const view = new SmoothEntity(ch, statusStore);

		const a = [];
		const b = [];
		view.onEvent((e) => a.push(e));
		view.onEvent((e) => b.push(e));

		const ev = { type: 'shot', key: '1:0', data: { dir: 'N' }, id: 1, origin: 'local' };
		ch.fire(ev);
		expect(a).toEqual([ev]);
		expect(b).toEqual([ev]);

		view.destroy();
	});

	it('the returned unsubscribe stops delivery to that handler only', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		const view = new SmoothEntity(ch, statusStore);

		const a = [];
		const b = [];
		const offA = view.onEvent((e) => a.push(e));
		view.onEvent((e) => b.push(e));

		ch.fire({ type: 'x', key: '1:0', data: {}, id: 1, origin: 'server' });
		offA();
		ch.fire({ type: 'y', key: '2:0', data: {}, id: 2, origin: 'server' });

		expect(a.map((e) => e.type)).toEqual(['x']); // stopped after offA
		expect(b.map((e) => e.type)).toEqual(['x', 'y']); // still receiving

		view.destroy();
	});

	it('preserves the current fan-out when handlers change during delivery', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		const view = new SmoothEntity(ch, statusStore);
		const calls = [];
		const add = () => calls.push('new');
		const remove = () => calls.push('old');
		view.onEvent(() => { calls.push('first'); stop(); view.onEvent(add); });
		const stop = view.onEvent(remove);
		view.onEvent(remove);
		ch.fire({});
		ch.fire({});
		expect(calls).toEqual(['first', 'old', 'first', 'new']);
		view.destroy();
	});

	it('destroy() detaches all subscribers and releases the channel', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		const view = new SmoothEntity(ch, statusStore);

		const seen = [];
		view.onEvent((e) => seen.push(e));
		view.destroy();
		expect(ch.destroyed).toBe(true);
		ch.fire({ type: 'z', key: '1:0', data: {}, id: 1, origin: 'server' });
		expect(seen).toEqual([]);
	});
});

describe('SmoothEntity reportCenter / clearCenter', () => {
	afterEach(() => {
		for (const dir of runeProbeDirs) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		runeProbeDirs.length = 0;
		if (existsSync(runeProbeRoot) && readdirSync(runeProbeRoot).length === 0) {
			rmSync(runeProbeRoot, { recursive: true, force: true });
		}
	});

	it('forwards a center, de-dupes an unchanged one, and forwards a clear (null)', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const reports = [];
		const view = new SmoothEntity(mockChannel(), statusStore, (c) => reports.push(c));

		view.reportCenter(10, 20);
		view.reportCenter(10, 20); // unchanged -> dropped
		view.reportCenter(11, 20); // moved -> sent
		view.reportCenter(NaN, 5); // non-finite -> dropped
		view.clearCenter();
		view.clearCenter(); // already cleared -> dropped
		view.reportCenter(11, 20); // after a clear, the prior center sends again

		expect(reports).toEqual([{ x: 10, y: 20 }, { x: 11, y: 20 }, null, { x: 11, y: 20 }]);
	});

	it('compares distance with the last sent center and transmits the latest eligible point per interval', async () => {
		const SmoothEntity = await loadSmoothEntity();
		vi.useFakeTimers();
		const reports = [];
		const view = new SmoothEntity(mockChannel(), statusStore, point => reports.push(point), { minDelta: 5, minIntervalMs: 100 });
		try {
			view.reportCenter(0, 0);
			view.reportCenter(8, 0);
			view.reportCenter(0, 1);
			vi.advanceTimersByTime(100);
			expect(reports).toEqual([{ x: 0, y: 0 }]);
			view.reportCenter(2, 2);
			view.reportCenter(3, 4);
			view.reportCenter(18, 19);
			view.reportCenter(9, 12);
			vi.advanceTimersByTime(99);
			expect(reports).toEqual([{ x: 0, y: 0 }, { x: 3, y: 4 }]);
			vi.advanceTimersByTime(1);
			expect(reports.at(-1)).toEqual({ x: 9, y: 12 });
			vi.advanceTimersByTime(500);
			expect(reports).toHaveLength(3);
		} finally { view.destroy(); vi.useRealTimers(); }
	});

	it('reconnects with the latest center and cancels trailing sends on clear and destroy', async () => {
		const SmoothEntity = await loadSmoothEntity();
		vi.useFakeTimers();
		const ch = mockChannel();
		const reports = [];
		let emit;
		const status = { subscribe(fn) { emit = fn; fn('open'); return () => {}; } };
		const view = new SmoothEntity(ch, status, point => reports.push(point), { minIntervalMs: 50 });
		try {
			view.reportCenter(1, 0);
			view.reportCenter(2, 0);
			emit('disconnected');
			view.reportCenter(3, 0);
			vi.advanceTimersByTime(100);
			emit('open');
			view.reportCenter(4, 0);
			expect(reports).toEqual([{ x: 1, y: 0 }]);
			ch.frame({}, new Map());
			view.reportCenter(5, 0);
			view.clearCenter();
			vi.advanceTimersByTime(100);
			expect(reports).toEqual([{ x: 1, y: 0 }, { x: 4, y: 0 }, null]);
			view.reportCenter(6, 0);
			view.reportCenter(7, 0);
			view.destroy();
			vi.advanceTimersByTime(100);
			expect(reports.at(-1)).toEqual({ x: 6, y: 0 });
		} finally { vi.useRealTimers(); }
	});

	it('delivers a trailing report after a suspended socket resumes', async () => {
		const SmoothEntity = await loadSmoothEntity();
		vi.useFakeTimers();
		const reports = [];
		let emit;
		const status = { subscribe(fn) { emit = fn; fn('open'); return () => {}; } };
		const view = new SmoothEntity(mockChannel(), status, point => reports.push(point), { minIntervalMs: 40 });
		try {
			view.reportCenter(1, 0);
			view.reportCenter(2, 0);
			emit('suspended');
			vi.advanceTimersByTime(40);
			expect(reports).toEqual([{ x: 1, y: 0 }]);
			emit('open');
			vi.advanceTimersByTime(40);
			expect(reports).toEqual([{ x: 1, y: 0 }, { x: 2, y: 0 }]);
		} finally { view.destroy(); vi.useRealTimers(); }
	});

	it('rejects invalid center reporting distances and timer intervals', async () => {
		const SmoothEntity = await loadSmoothEntity();
		for (const center of [{ minDelta: -1 }, { minDelta: Infinity }, { minIntervalMs: 0.1 }, { minIntervalMs: 2147483648 }]) {
			expect(() => new SmoothEntity(mockChannel(), statusStore, () => {}, center)).toThrow(RangeError);
		}
	});

	it('is inert when the topic has no interest (no report fn wired)', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const view = new SmoothEntity(mockChannel(), statusStore); // no reportCenter fn
		expect(() => { view.reportCenter(1, 2); view.clearCenter(); }).not.toThrow();
	});

	it('re-reports a set center on the first frame after a (re)connect so a free-cam survives a reconnect', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		let emit;
		// Real adapter status vocabulary: 'connecting' -> 'open' on connect,
		// 'disconnected' -> 'connecting' -> 'open' on a reconnect.
		const status = { subscribe: (fn) => { emit = fn; fn('connecting'); return () => {}; } };
		const reports = [];
		const view = new SmoothEntity(ch, status, (c) => reports.push(c));

		emit('open'); // initial connect, no center yet -> no pending re-send
		view.reportCenter(7, 8); // sent immediately
		ch.frame({ x: 0, y: 0 }, new Map()); // a frame with nothing pending -> no extra send
		expect(reports).toEqual([{ x: 7, y: 8 }]);

		// Reconnect on a new socket: the server has dropped the center; the next
		// frame re-establishes it.
		emit('disconnected');
		emit('connecting');
		emit('open');
		ch.frame({ x: 0, y: 0 }, new Map());
		expect(reports).toEqual([{ x: 7, y: 8 }, { x: 7, y: 8 }]);

		// A second frame does not re-send again (the flag was cleared).
		ch.frame({ x: 0, y: 0 }, new Map());
		expect(reports).toHaveLength(2);
	});

	it('does not re-send the center on a socket-survived suspended -> open refocus', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		let emit;
		const status = { subscribe: (fn) => { emit = fn; fn('connecting'); return () => {}; } };
		const reports = [];
		const view = new SmoothEntity(ch, status, (c) => reports.push(c));

		emit('open');
		view.reportCenter(7, 8);
		ch.frame({ x: 0, y: 0 }, new Map());
		expect(reports).toEqual([{ x: 7, y: 8 }]);

		// Background then foreground with the socket alive: server interest is
		// intact (the adapter soft-resumes in place), so no re-send.
		emit('suspended');
		view.reportCenter(9, 10);
		view.clearCenter();
		view.reportCenter(11, 12);
		expect(reports).toEqual([{ x: 7, y: 8 }, { x: 9, y: 10 }, null, { x: 11, y: 12 }]);
		emit('open');
		ch.frame({ x: 0, y: 0 }, new Map());
		expect(reports).toHaveLength(4);
		view.destroy();
	});
});

describe('SmoothEntity stall and freshness', () => {
	afterEach(() => {
		for (const dir of runeProbeDirs) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		runeProbeDirs.length = 0;
		if (existsSync(runeProbeRoot) && readdirSync(runeProbeRoot).length === 0) {
			rmSync(runeProbeRoot, { recursive: true, force: true });
		}
	});

	it('surfaces stalled and folds it into degraded health', async () => {
		globalThis.__degradedCalls = [];
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		const view = new SmoothEntity(ch, statusStore);
		expect(view.stalled).toBe(false);
		ch.stall(true);
		expect(view.stalled).toBe(true);
		expect(globalThis.__degradedCalls).toEqual([true]); // stall alone flips degraded
		ch.stall(false);
		expect(view.stalled).toBe(false);
		expect(globalThis.__degradedCalls).toEqual([true, false]);
		view.destroy();
	});

	it('keeps degraded set while either overflow or stall is active', async () => {
		globalThis.__degradedCalls = [];
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		const view = new SmoothEntity(ch, statusStore);
		ch.overflow(true); // -> degraded true
		ch.stall(true); // still degraded, no new transition
		ch.overflow(false); // stall still active -> stays degraded
		ch.stall(false); // both clear -> degraded false
		expect(globalThis.__degradedCalls).toEqual([true, false]);
		view.destroy();
	});

	it('reports per-entity freshness from the remote frame tag', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		const view = new SmoothEntity(ch, statusStore);
		const other = { x: 5, y: 5, [SMOOTH_FRESHNESS]: 'coasting' };
		ch.frame({ x: 0, y: 0 }, new Map([['other', other]]));
		expect(view.freshness('other')).toBe('coasting');
		expect(view.freshness('absent')).toBeUndefined();
		view.destroy();
	});
});

describe('SmoothEntity state identity (raw state, no deep proxy)', () => {
	afterEach(() => {
		for (const dir of runeProbeDirs) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		runeProbeDirs.length = 0;
		if (existsSync(runeProbeRoot) && readdirSync(runeProbeRoot).length === 0) {
			rmSync(runeProbeRoot, { recursive: true, force: true });
		}
	});

	// Apps hang shared immutable records off their states and compare them by
	// reference (an identity-keyed Map, a frozen singleton). The view must hand
	// back the channel's objects untouched: a deep $state proxy would wrap every
	// nested read in a fresh proxy and silently break those comparisons.
	it('local and remote hand back the channel frame objects by reference, nested records included', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		const view = new SmoothEntity(ch, statusStore);

		const RECORD = Object.freeze({ speed: 24, name: 'ak' });
		const REGISTRY = new Map([[RECORD, 3]]);
		const local = { x: 1, y: 2, weapon: RECORD };
		const remoteState = { x: 5, y: 6, weapon: RECORD };
		ch.frame(local, new Map([['peer', remoteState]]));

		expect(view.local).toBe(local); // the frame object itself, not a wrapper
		expect(view.local.weapon).toBe(RECORD); // nested reads keep identity
		expect(REGISTRY.get(view.local.weapon)).toBe(3); // identity-keyed lookups resolve
		expect(view.remote.get('peer')).toBe(remoteState);
		expect(view.remote.get('peer').weapon).toBe(RECORD);

		// Reactivity by replacement still holds: a new frame shows through.
		const next = { x: 9, y: 9, weapon: RECORD };
		ch.frame(next, new Map());
		expect(view.local).toBe(next);
		expect(view.remote.size).toBe(0);

		view.destroy();
	});
});

describe('SmoothEntity shoot', () => {
	afterEach(() => {
		for (const dir of runeProbeDirs) {
			if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
		}
		runeProbeDirs.length = 0;
		if (existsSync(runeProbeRoot) && readdirSync(runeProbeRoot).length === 0) {
			rmSync(runeProbeRoot, { recursive: true, force: true });
		}
	});

	// The facade is the surface every app calls. The channel below it takes an
	// options argument carrying the app's capture-time render instant; a facade
	// that forwards only the command makes that instant vanish one layer down,
	// which is indistinguishable from the server ignoring it.
	it('forwards the options argument to the channel by identity', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		const view = new SmoothEntity(ch, statusStore);

		const cmd = { angle: 0.5 };
		const options = { rt: 12345 };
		view.shoot(cmd, options);
		view.shoot(cmd);

		expect(ch.shots).toHaveLength(2);
		expect(ch.shots[0].cmd).toBe(cmd);
		expect(ch.shots[0].options).toBe(options);
		expect(ch.shots[1].options).toBeUndefined();

		view.destroy();
	});

	// End to end through the real adapter channel: the instant supplied at the
	// facade is the instant the transport sends, so an app can measure the
	// rewind ceiling from its own side.
	it('carries an app-supplied render instant through the real channel to the transport', async () => {
		const { createTestServer } = await import('svelte-adapter-uws/testing');
		const { connect, status } = await import('svelte-adapter-uws/client');
		const { createSmoothChannel } = await import('svelte-adapter-uws/plugins/smooth/client');
		const SmoothEntity = await loadSmoothEntity();

		const transport = {
			shots: [],
			sendCommand() {},
			sendShoot(payload) {
				transport.shots.push(payload);
			},
			sync: () => Promise.resolve({
				topic: 'st-facade',
				t: Date.now(),
				you: 'me',
				ack: 0,
				lc: 1,
				states: [{ key: 'me', state: { x: 0, y: 0 } }]
			})
		};
		// The channel syncs on an open socket. Wait for the reply to establish
		// our entity and seed the server clock before capturing a render instant.
		const server = await createTestServer({ handler: {} });
		let connection, view;
		try {
			connection = connect({ url: server.wsUrl });
			const ch = createSmoothChannel({
				apply: (state) => state,
				initial: { x: 0, y: 0 },
				transport
			});
			view = new SmoothEntity(ch, status);
			await expect.poll(() => view.self).toBe('me');

			const held = view.now() - 750;
			view.shoot({ angle: 1 }, { rt: held });
			view.shoot({ angle: 1 });

			expect(transport.shots).toHaveLength(2);
			expect(transport.shots[0].rt).toBe(held);
			expect(Number.isFinite(transport.shots[1].rt)).toBe(true);
			expect(transport.shots[1].rt).not.toBe(held);
		} finally {
			view?.destroy();
			connection?.close();
			await server.close();
		}
	});

	it('delivers matching cell-scoped events via the raw events store without dropping legitimate same-turn events', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		ch.topic = '__smooth:arena:r1';
		let pushEvent;
		const eventsStore = {
			subscribe(fn) {
				pushEvent = fn;
				// Synchronous stale replay before live attach must be ignored.
				fn({ topic: '__smoothcell:arena:r1#0,0', event: 'event', data: { type: 'stale', key: '0:0', data: {}, id: 0 } });
				return () => { pushEvent = null; };
			}
		};
		const view = new SmoothEntity(ch, statusStore, undefined, undefined, eventsStore);
		const seen = [];
		view.onEvent((e) => seen.push(e));

		// Matching cell event arrives with origin:'server'.
		const shotPayload = { dir: 'E' };
		pushEvent({ topic: '__smoothcell:arena:r1#0,0', event: 'event', data: { type: 'shot', key: '1:0', data: shotPayload, id: 1 } });
		// Unrelated rooms (prefix collision, '#' in name, empty room, empty cell) are ignored.
		pushEvent({ topic: '__smoothcell:arena:r10#0,0', event: 'event', data: { type: 'shot', key: '2:0', data: {}, id: 2 } });
		pushEvent({ topic: '__smoothcell:arena:r1#sub#0,0', event: 'event', data: { type: 'shot', key: '3:0', data: {}, id: 3 } });
		pushEvent({ topic: '__smoothcell:#0,0', event: 'event', data: { type: 'shot', key: '3:1', data: {}, id: 3 } });
		pushEvent({ topic: '__smoothcell:arena:r1#', event: 'event', data: { type: 'shot', key: '3:2', data: {}, id: 3 } });
		// Non-'event' cell frames (updates/removes) are ignored.
		pushEvent({ topic: '__smoothcell:arena:r1#0,0', event: 'update', data: { key: 'u2', data: { x: 1, y: 2 } } });
		// Two distinct same-turn events sharing default key and primitive data are both delivered.
		ch.fire({ type: 'ping', key: '1:0', data: 'ok', id: 1, origin: 'server' });
		pushEvent({ topic: '__smoothcell:arena:r1#0,0', event: 'event', data: { type: 'ping', key: '1:0', data: 'ok', id: 1 } });

		expect(seen).toEqual([
			{ type: 'shot', key: '1:0', data: shotPayload, id: 1, origin: 'server' },
			{ type: 'ping', key: '1:0', data: 'ok', id: 1, origin: 'server' },
			{ type: 'ping', key: '1:0', data: 'ok', id: 1, origin: 'server' }
		]);

		view.destroy();
		expect(pushEvent).toBeNull();
	});

	it('skips the fallback raw events subscription when the channel handles cell events natively', async () => {
		const SmoothEntity = await loadSmoothEntity();
		const ch = mockChannel();
		ch.topic = '__smooth:arena:r1';
		ch.cellEvents = true;
		let subscribed = false;
		const eventsStore = { subscribe() { subscribed = true; return () => {}; } };
		const view = new SmoothEntity(ch, statusStore, undefined, undefined, eventsStore);
		expect(subscribed).toBe(false);
		view.destroy();
	});

	it('answers a server resync event in open and suspended tabs, falling back to transport.sync when channel.resync ignores suspended', async () => {
		const { createSmoothView } = await loadSmoothModule();
		let currentPhase = 'open';
		const statusSubs = new Set();
		const eventSubs = new Set();
		const status = {
			subscribe(fn) {
				statusSubs.add(fn);
				fn(currentPhase);
				return () => statusSubs.delete(fn);
			}
		};
		const events = {
			subscribe(fn) {
				eventSubs.add(fn);
				// Stale replay on attach must be ignored.
				fn({ topic: '__smooth:shape:arena', event: 'resync', data: {} });
				return () => eventSubs.delete(fn);
			}
		};
		const setPhase = (p) => { currentPhase = p; for (const fn of statusSubs) fn(p); };
		const emit = (ev) => { for (const fn of eventSubs) fn(ev); };

		let transport;
		const ch = mockChannel();
		ch.topic = '__smooth:shape:arena';
		ch.resync = vi.fn(() => {
			if (currentPhase === 'open') Promise.resolve().then(() => transport.sync());
			// Simulate an adapter whose channel.resync() no-ops while suspended.
		});
		const sync = vi.fn(async () => ({ topic: 'shape:arena', you: 'ann', t: Date.now(), ack: 0, states: [] }));
		const centerSend = vi.fn();
		const rpc = (path) => path.endsWith('/sync') ? sync : { fireAndForget: path.endsWith('/center') ? centerSend : vi.fn(), send: vi.fn() };
		const adapter = {
			createSmoothChannel({ transport: t }) {
				transport = t;
				return ch;
			}
		};
		const shape = generatedFactory(createSmoothView, adapter, status, rpc, {}, events);
		const view = shape.smooth('arena', {});

		// Initial replay ignored
		await Promise.resolve();
		expect(ch.resync).not.toHaveBeenCalled();
		expect(sync).not.toHaveBeenCalled();

		// Unrelated topic ignored
		emit({ topic: '__smooth:shape:other', event: 'resync', data: {} });
		await Promise.resolve();
		expect(ch.resync).not.toHaveBeenCalled();

		// An older server passes the event for another user on
		ch.self = 'ann';
		emit({ topic: '__smooth:shape:arena', event: 'resync', data: { key: 'bob' } });
		await Promise.resolve();
		expect(ch.resync).not.toHaveBeenCalled();

		// Matching topic in 'open' calls channel.resync()
		emit({ topic: '__smooth:shape:arena', event: 'resync', data: { key: 'ann' } });
		await Promise.resolve();
		await Promise.resolve();
		expect(ch.resync).toHaveBeenCalledTimes(1);
		expect(sync).toHaveBeenCalledTimes(1);

		// Reported center is re-sent only after the resync reply completes, not on a frame while sync is in flight
		view.reportCenter(42, 99);
		expect(centerSend).toHaveBeenCalledTimes(1);
		let finishDeferredSync;
		sync.mockImplementationOnce(() => new Promise((resolve) => { finishDeferredSync = () => resolve({ topic: 'shape:arena', you: 'ann', t: Date.now(), ack: 0, states: [] }); }));
		emit({ topic: '__smooth:shape:arena', event: 'resync', data: {} });
		await Promise.resolve();
		// Frame while sync is still in flight must NOT flush center early
		ch.frame?.({ x: 0, y: 0 }, new Map());
		expect(centerSend).toHaveBeenCalledTimes(1);
		finishDeferredSync();
		await Promise.resolve();
		await Promise.resolve();
		ch.frame?.({ x: 0, y: 0 }, new Map());
		expect(centerSend).toHaveBeenCalledTimes(2);
		expect(ch.resync).toHaveBeenCalledTimes(2);
		expect(sync).toHaveBeenCalledTimes(2);

		// Matching topic in 'suspended' falls back to transport.sync() when channel.resync() is a no-op
		setPhase('suspended');
		emit({ topic: '__smooth:shape:arena', event: 'resync', data: {} });
		await Promise.resolve();
		await Promise.resolve();
		expect(ch.resync).toHaveBeenCalledTimes(3);
		expect(sync).toHaveBeenCalledTimes(3);

		// Disconnected does not trigger resync
		setPhase('disconnected');
		emit({ topic: '__smooth:shape:arena', event: 'resync', data: {} });
		await Promise.resolve();
		await Promise.resolve();
		expect(ch.resync).toHaveBeenCalledTimes(3);
		expect(sync).toHaveBeenCalledTimes(3);

		// Destroyed view unsubscribes and ignores further events
		view.destroy();
		setPhase('open');
		emit({ topic: '__smooth:shape:arena', event: 'resync', data: {} });
		await Promise.resolve();
		expect(ch.resync).toHaveBeenCalledTimes(3);
		expect(eventSubs.size).toBe(0);
		expect(statusSubs.size).toBe(0);
	});

	it('reclaims entity over the real binary-negotiated adapter when a second tab closes', async () => {
		const { createSmoothView } = await loadSmoothModule();
		const { createTestServer } = await import('svelte-adapter-uws/testing');
		const runtime = await import('svelte-adapter-uws/plugins/smooth');
		const adapter = await import('svelte-adapter-uws/plugins/smooth/client');
		const network = await import('svelte-adapter-uws/client');
		const client = await import('../src/client.js');
		const api = await import('../src/server.js');
		const hooks = api.realtime();
		const server = await createTestServer({
			handler: {
				...hooks,
				upgrade(req) {
					const url = new URL(req.url, 'http://localhost');
					return { id: url.searchParams.get('id') || 'ann' };
				}
			}
		});
		const wait = (check) => vi.waitFor(check, { timeout: 5000, interval: 10 });
		let view, connection, tab2, bob;
		try {
			api._setSmoothRuntime(runtime);
			const shape = api.live.smooth({
				topic: (_ctx, room) => 'real-handover:' + room,
				topicArgs: 1,
				tickMs: 20,
				initial: { x: 0, y: 0 },
				apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y })
			});
			for (const op of ['Sync', 'Command', 'Action', 'Center']) {
				api.__register('board/shape/__smooth/' + op.toLowerCase(), shape['__smooth' + op], 'board');
			}

			// Bob observes over a real WebSocket
			bob = new WebSocket(server.wsUrl + '?id=bob');
			const bobFrames = [];
			bob.addEventListener('message', ({ data }) => { if (typeof data === 'string') bobFrames.push(JSON.parse(data)); });
			await new Promise((resolve, reject) => { bob.addEventListener('open', resolve, { once: true }); bob.addEventListener('error', reject, { once: true }); });
			bob.send(JSON.stringify({ rpc: 'board/shape/__smooth/sync', id: 'bob-1', args: ['arena', { __smoothView: crypto.randomUUID() }] }));
			await wait(() => expect(bobFrames.some((f) => f.topic === '__rpc' && f.event === 'bob-1' && f.data?.ok)).toBe(true));

			// Tab 1 uses the real compiled createSmoothView + real adapter channel (binary wire)
			connection = network.connect({ url: server.wsUrl + '?id=ann' });
			let subscriptions = 0;
			const status = {
				subscribe(fn) {
					subscriptions++;
					return client.status.subscribe(fn);
				}
			};
			const factory = generatedFactory(createSmoothView, adapter, status, client.__rpc, network, client.__events);
			view = factory.smooth('arena', {
				mode: 'pull',
				cmdRate: 0,
				initial: { x: 0, y: 0 },
				apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y })
			});
			await wait(() => expect(view.self).toBe('ann'));
			view.command({ dx: 20 });
			view.sample();
			await wait(() => expect(bobFrames.some((f) => f.event === 'update' && f.data?.key === 'ann' && f.data?.data?.x === 20)).toBe(true));

			// Tab 2 joins as 'ann' and takes ownership
			tab2 = new WebSocket(server.wsUrl + '?id=ann');
			const tab2Frames = [];
			tab2.addEventListener('message', ({ data }) => { if (typeof data === 'string') tab2Frames.push(JSON.parse(data)); });
			await new Promise((resolve, reject) => { tab2.addEventListener('open', resolve, { once: true }); tab2.addEventListener('error', reject, { once: true }); });
			tab2.send(JSON.stringify({ rpc: 'board/shape/__smooth/sync', id: 'tab2-1', args: ['arena', { __smoothView: crypto.randomUUID() }] }));
			await wait(() => expect(tab2Frames.some((f) => f.topic === '__rpc' && f.event === 'tab2-1' && f.data?.ok)).toBe(true));

			const bobBefore = bobFrames.length;
			const { _smoothTopics } = await import('../src/server/smooth.js');
			const rec = _smoothTopics.get('real-handover:arena');
			// Close Tab 2 -> server sends JSON-fallback 'resync' over Tab 1's binary-negotiated socket
			await new Promise((resolve) => { tab2.addEventListener('close', resolve, { once: true }); tab2.close(); });
			// Wait until Tab 1's resync completes and clears the handover
			await wait(() => expect(rec.handovers).toBeNull());
			expect(rec.authority.get('ann')?.state).toEqual({ x: 20, y: 0 });
			// Tab 1's next command counts from 20 -> 25
			view.command({ dx: 5 });
			await wait(() => {
				// Like an app's frame loop: the tab may still be waiting for its join reply.
				view.sample();
				expect(bobFrames.slice(bobBefore).some((f) => f.event === 'update' && f.data?.key === 'ann' && f.data?.data?.x === 25)).toBe(true);
			});
			expect(bobFrames.slice(bobBefore).filter((f) => f.event === 'remove' && f.data?.key === 'ann')).toEqual([]);

			// A pending leave keeps the same connection listener until it is sent or cancelled.
			const beforeLeave = subscriptions;
			view.destroy();
			view = null;
			expect(subscriptions).toBe(beforeLeave);
		} finally {
			view?.destroy();
			if (tab2 && tab2.readyState !== WebSocket.CLOSED) tab2.close();
			if (bob && bob.readyState !== WebSocket.CLOSED) bob.close();
			connection?.close();
			await server.close();
			api._resetSmooth();
			api._setSmoothRuntime(null);
		}
	}, 20000);

	it('sends __smooth/leave via .send() 5 s after destroy, waits for an in-flight join, and cancels on disconnect', async () => {
		const { createSmoothView } = await loadSmoothModule();
		vi.useFakeTimers();
		let currentPhase = 'open';
		const statusSubs = new Set();
		const status = {
			subscribe(fn) {
				statusSubs.add(fn);
				fn(currentPhase);
				return () => statusSubs.delete(fn);
			}
		};
		const setPhase = (p) => { currentPhase = p; for (const fn of statusSubs) fn(p); };
		const leaveSend = vi.fn();
		const leaveFire = vi.fn();
		const syncCalls = [];
		const sync = vi.fn((room, opts) => {
			syncCalls.push({ room, opts });
			return Promise.resolve({ topic: 'shape:' + room, you: 'ann', t: Date.now(), ack: 0, states: [] });
		});
		const rpc = (path) => {
			if (path.endsWith('/sync')) return sync;
			if (path.endsWith('/leave')) return { send: leaveSend, fireAndForget: leaveFire };
			return { fireAndForget: vi.fn(), send: vi.fn() };
		};
		const transports = [];
		const adapter = {
			createSmoothChannel({ transport }) {
				transports.push(transport);
				return mockChannel();
			}
		};
		const shape = generatedFactory(createSmoothView, adapter, status, rpc);
		try {
			// 1. Destroyed after join: waits 5 s, then calls _leave.send() (not fireAndForget)
			const v1 = shape.smooth('r1', {});
			await transports[0].sync();
			const id1 = syncCalls[0].opts.__smoothView;
			v1.destroy();
			await vi.advanceTimersByTimeAsync(4999);
			expect(leaveSend).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(leaveSend).toHaveBeenCalledTimes(1);
			expect(leaveSend).toHaveBeenLastCalledWith('r1', { __smoothView: id1 });
			expect(leaveFire).not.toHaveBeenCalled();
			expect(statusSubs.size).toBe(0);

			// 2. Destroyed while its first join is still running: waits for join, THEN waits 5 s
			let resolveJoin;
			sync.mockImplementationOnce((room, opts) => {
				syncCalls.push({ room, opts });
				return new Promise((r) => { resolveJoin = () => r({ topic: 'shape:' + room, you: 'ann', t: Date.now(), ack: 0, states: [] }); });
			});
			const v2 = shape.smooth('r2', {});
			const pendingJoin = transports[1].sync();
			const id2 = syncCalls[1].opts.__smoothView;
			v2.destroy();
			await vi.advanceTimersByTimeAsync(10000);
			expect(leaveSend).toHaveBeenCalledTimes(1); // still waiting for in-flight join
			resolveJoin();
			await pendingJoin;
			await vi.advanceTimersByTimeAsync(4999);
			expect(leaveSend).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(leaveSend).toHaveBeenCalledTimes(2);
			expect(leaveSend).toHaveBeenLastCalledWith('r2', { __smoothView: id2 });

			// 3. Disconnecting before the 5 s timer fires cancels the leave and releases listeners
			const v3 = shape.smooth('r3', {});
			await transports[2].sync();
			v3.destroy();
			await vi.advanceTimersByTimeAsync(2000);
			setPhase('disconnected');
			await vi.advanceTimersByTimeAsync(10000);
			expect(leaveSend).toHaveBeenCalledTimes(2);
			expect(statusSubs.size).toBe(0);

			// 4. Going to background ('suspended') keeps the socket up and still sends the leave
			setPhase('open');
			const v4 = shape.smooth('r4', {});
			await transports[3].sync();
			const id4 = syncCalls[3].opts.__smoothView;
			v4.destroy();
			setPhase('suspended');
			await vi.advanceTimersByTimeAsync(5000);
			expect(leaveSend).toHaveBeenCalledTimes(3);
			expect(leaveSend).toHaveBeenLastCalledWith('r4', { __smoothView: id4 });

			// 5. Destroyed before any sync ever started sends nothing
			setPhase('open');
			const v5 = shape.smooth('r5', {});
			v5.destroy();
			await vi.advanceTimersByTimeAsync(10000);
			expect(leaveSend).toHaveBeenCalledTimes(3);

			// 6. Synced on an old socket, then reconnected without resyncing yet -> destroy sends nothing
			setPhase('open');
			const v6 = shape.smooth('r6', {});
			await transports[5].sync();
			setPhase('disconnected');
			setPhase('open');
			v6.destroy();
			await vi.advanceTimersByTimeAsync(10000);
			expect(leaveSend).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});
});
