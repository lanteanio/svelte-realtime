import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';

const TICKS = 120;

// Plays TICKS ticks in a process of its own, because old space must hold
// nothing but this game. A young collection follows each tick. Returns the
// share of the states of all ticks that reached old space.
function play(states, floats, game) {
	const module = new URL('../src/server.js', import.meta.url).href;
	const script = `
import v8 from 'node:v8';
const { live, handleRpc, __register } = await import(${JSON.stringify(module)});
const FLOATS = ${floats};
const stateOf = x => ({ x, trail: new Array(FLOATS).fill(x + 0.5) });
const until = async read => { const end = performance.now() + 10000; while (!read()) { if (performance.now() > end) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 1)); } };
const sent = { ack: 0, update: 0 };
let joined = 0;
const platform = {
	publish: () => true, subscribers: () => 1, authorizeWireSubscribe: () => 'strict',
	send(_ws, topic, event, data) { if (topic === '__rpc') { if (data.ok) joined++; } else if (event in sent) sent[event]++; return 1; },
	subscribe: (ws, topic) => { ws.topics.add(topic); return null; }, unsubscribe: (ws, topic) => ws.topics.delete(topic)
};
const player = id => { const topics = new Set(); return { topics, getUserData: () => ({ id }), subscribe: t => topics.add(t), unsubscribe: t => topics.delete(t), isSubscribed: t => topics.has(t) }; };
const send = (ws, frame) => handleRpc(ws, new TextEncoder().encode(JSON.stringify(frame)).buffer, platform);
const open = async (options, players) => {
	const shape = live.smooth({ topic: () => 'arena', tickMs: 2, initial: { x: 0, trail: [] }, ...options });
	__register('game/shape/__smooth/sync', shape.__smoothSync, 'game');
	__register('game/shape/__smooth/command', shape.__smoothCommand, 'game');
	for (const ws of players) send(ws, { rpc: 'game/shape/__smooth/sync', id: 'join', args: [] });
	await until(() => joined === players.length);
};
const command = (ws, id) => send(ws, { rpc: 'game/shape/__smooth/command', args: [[{ id, cmd: { dx: 1 } }]] });
const oldSpace = () => v8.getHeapSpaceStatistics().filter(s => /old|large_object/.test(s.space_name)).reduce((sum, s) => sum + s.space_used_size, 0);
${game}
for (let id = 1; id <= 10; id++) await tick(id);
global.gc();
const start = oldSpace();
// The highest value counts: V8 may run a major collection at any time.
let peak = 0;
for (let id = 11; id <= 10 + ${TICKS}; id++) { await tick(id); global.gc({ type: 'minor' }); peak = Math.max(peak, oldSpace() - start); }
console.log(JSON.stringify(peak / (${TICKS} * ${states} * FLOATS * 8)));
process.exit(0);
`;
	// V8 may decide to allocate the state objects of this game in old space. A
	// dead state there keeps its young array alive, whoever let go of it.
	const flags = ['--expose-gc', '--no-allocation-site-pretenuring'];
	const output = execFileSync(process.execPath, [...flags, '--input-type=module', '--eval', script], {
		encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
	});
	return JSON.parse(output.trim().split('\n').at(-1));
}

it('lets a young collection free the packed states of past ticks', () => {
	expect(play(1, 4096, `
let applied = 0, packed = 0;
const ws = player('player');
await open({
	apply: (state, cmd) => { applied++; return stateOf(state.x + cmd.dx); },
	wire: { state: { pack: state => { packed++; return [state.x]; }, unpack: ([x]) => ({ x, trail: [] }) } }
}, [ws]);
const tick = async id => { const before = packed; command(ws, id); await until(() => applied >= id && packed > before); };
`)).toBeLessThan(0.2);
}, 40000);

it('lets a young collection free the states of paced acknowledgements', () => {
	expect(play(32, 1024, `
let applied = 0;
const players = Array.from({ length: 32 }, (_, i) => player('p' + i));
await open({ ackHz: 50, apply: state => { applied++; return stateOf(state.x + 1); } }, players);
// Not waiting for the acknowledgements lets them wait through several collections.
const tick = async id => { const before = applied; for (const ws of players) command(ws, id); await until(() => applied >= before + players.length); };
`)).toBeLessThan(0.05);
}, 40000);

it('lets a young collection free the states another server relayed', () => {
	expect(play(4, 4096, `
let hooks, topic, seq = 1;
platform.smooth = {
	ownershipVersion: 1, instanceId: 'B', onMessage(h) { hooks = h; },
	async acquireOwner() { return null; }, async renewOwner() { return null; }, async releaseOwner() { return true; },
	requestSync(t, _id, _o, reply) { topic = t; setTimeout(() => hooks.onSyncReply(t, reply, { states: [{ key: 'me', state: stateOf(0) }], ack: 0, t: Date.now() }, '1'), 1); },
	relayCommand() {}, relayLeave() {}, sendSyncReply() {}, relayBroadcast() {}, relayAck() {}
};
await open({ apply: state => state, interest: { radius: 1000, position: state => ({ x: state.x, y: 0 }) } }, [player('me')]);
const tick = async id => { const before = sent.update; for (let k = 0; k < 4; k++) hooks.onBroadcast(topic, 'update', { key: 'e' + k, data: stateOf(id + k) }, undefined, seq++, 'A', '1'); await until(() => sent.update >= before + 4); };
`)).toBeLessThan(0.2);
}, 40000);
