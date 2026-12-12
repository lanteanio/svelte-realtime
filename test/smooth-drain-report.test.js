// Production smooth callback failures use the operational sink.
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../src/server/env.js', () => ({ _IS_DEV: false }));
import * as runtime from 'svelte-adapter-uws/plugins/smooth';
import { live, handleRpc, __register, _setSmoothRuntime, _resetSmooth, setOperationalEventSink } from '../src/server.js';
import { _smoothTopics } from '../src/server/smooth.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

afterEach(() => { vi.restoreAllMocks(); _resetSmooth(); _setSmoothRuntime(null); resetRuntimeEnv(); });
const settle = () => new Promise(resolve => setImmediate(resolve));

it('reports a private smooth drain failure through the sink once without printing', async ({ onTestFinished }) => {
	const timers = new Map();
	setRuntimeEnv({ clock: { monotonic: () => 0 }, timers: {
		set(fn, _delay, ...args) { const token = {}; timers.set(token, () => fn(...args)); return token; },
		clear(token) { timers.delete(token); }
	} });
	_setSmoothRuntime(runtime);
	const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
	const records = [];
	onTestFinished(setOperationalEventSink(record => { records.push(record); }));
	const shape = live.smooth({ topic: 'production-line', tickMs: 20, initial: { x: 0 }, apply: (state, cmd) => ({ x: state.x + cmd.dx }) });
	__register('prod/sync', shape.__smoothSync, 'prod');
	__register('prod/command', shape.__smoothCommand, 'prod');
	const platform = mockPlatform(), ws = mockWs({ id: 'player' });
	let id = 0;
	const send = (rpc, args) => handleRpc(ws, new TextEncoder().encode(JSON.stringify({ rpc, id: 'r' + ++id, args })).buffer, platform);
	send('prod/sync', []);
	for (let i = 0; i < 50 && !platform.sent.some(m => m.event === 'r1'); i++) await settle();
	send('prod/command', [[{ id: 1, cmd: null }]]);
	const record = () => _smoothTopics.get('production-line');
	const queued = () => record()?.authority.catalog().some(({ key }) => record().authority.get(key).queue.length > 0);
	for (let i = 0; i < 50 && !queued(); i++) await settle();
	expect(queued()).toBe(true);
	for (const [token, fire] of [...timers]) { timers.delete(token); fire(); }
	expect(printed).not.toHaveBeenCalled();
	expect(records).toMatchObject([{
		event: 'smooth.tick.callback-failed', message: expect.stringContaining('REALTIME-ERR-SMOOTH-DRAIN'),
		attributes: { phase: 'command', suppressed: 0, topic: { ref: expect.stringMatching(/^topic:/) }, error: { valueType: 'error' } }
	}]);
	expect(JSON.stringify(records)).not.toMatch(/production-line|player|TypeError|Cannot read/);
});
