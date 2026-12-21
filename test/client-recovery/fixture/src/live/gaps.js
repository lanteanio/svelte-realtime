import * as Y from 'yjs';
import { live, guard, LiveError } from 'svelte-realtime/server';
import { applyMotion } from '../lib/motion.js';

const rooms = new Map();
function room(name) {
	let state = rooms.get(name);
	if (!state) { state = { rows: new Map(), loads: 0, version: 0, effects: 0, timeline: [], whole: { id: 'seed', value: 0 } }; rooms.set(name, state); }
	return state;
}

export const _guard = guard({ authenticated: true });

export const items = live.stream((ctx, name) => 'gap:' + name, (_ctx, name) => {
	const state = room(name); state.loads++;
	return [...state.rows.values()].map(row => ({ ...row }));
}, { merge: 'crud', key: 'id', rowVersion: 'version', replay: true });

export const write = live((ctx, name, id, value) => {
	const state = room(name);
	const row = { id, value, version: ++state.version };
	const event = state.rows.has(id) ? 'updated' : 'created';
	state.rows.set(id, row); state.effects++;
	ctx.publish('gap:' + name, event, row);
	return row;
});

export const remove = live((ctx, name, id) => {
	const state = room(name); const row = { id, version: ++state.version };
	state.rows.delete(id); state.effects++;
	ctx.publish('gap:' + name, 'deleted', row);
	return row;
});

export const inspect = live((_ctx, name) => {
	const state = room(name);
	return { rows: [...state.rows.values()], loads: state.loads, effects: state.effects, timeline: state.timeline, whole: state.whole };
});

// Application retention can remove old rows without advancing the publish cursor.
export const expire = live((_ctx, name, id) => room(name).rows.delete(id));

export const board = live.multiplayer({
	topic: (ctx, name) => 'gap-room:' + name,
	topicArgs: 1,
	init: () => [],
	presence: ctx => ({ name: ctx.user.id }),
	cursors: { throttle: 1 },
	typing: true,
	selections: 'offset'
});

export const motion = live.smooth({
	topic: (ctx, name) => 'gap-motion:' + name,
	topicArgs: 1, tickMs: 20,
	initial: { x: 0, y: 0, score: 0 }, apply: applyMotion,
	guard: ctx => typeof ctx.user?.id === 'string'
});

export const document = live.doc({
	topic: (ctx, name) => 'gap-doc:' + name,
	guard: ctx => typeof ctx.user?.id === 'string'
});

const largeSnapshots = new Map();
function buildLargeSnapshot(targetBytes) {
	const doc = new Y.Doc();
	const root = doc.getMap('root');
	let i = 0;
	while (true) {
		const cur = Y.encodeStateAsUpdate(doc);
		const rem = targetBytes - cur.byteLength;
		if (rem <= 64) {
			if (rem > 16) root.set('tail', 't'.repeat(rem - 12));
			break;
		}
		const len = Math.min(4096, rem - 24);
		if (len <= 0) break;
		root.set('k' + String(i).padStart(4, '0'), String.fromCharCode(97 + (i % 26)).repeat(len));
		i++;
	}
	const bytes = Y.encodeStateAsUpdate(doc);
	const meta = { bytes: bytes.byteLength, size: root.size, first: root.get('k0000'), lastKey: 'k' + String(i - 1).padStart(4, '0'), last: root.get('k' + String(i - 1).padStart(4, '0')) };
	doc.destroy();
	return { bytes, meta };
}

export const seedLargeDoc = live((_ctx, name, targetBytes) => {
	const built = buildLargeSnapshot(targetBytes);
	largeSnapshots.set('gap-large:' + name, built.bytes);
	return built.meta;
});

export const largeDoc = live.map({
	topic: (ctx, name) => 'gap-large:' + name,
	guard: ctx => typeof ctx.user?.id === 'string',
	persist: {
		load: topic => largeSnapshots.get(topic) ?? null,
		store: (topic, bytes) => { largeSnapshots.set(topic, bytes); }
	}
});

export const timeline = live.stream((ctx, name) => 'gap-latest:' + name, (_ctx, name) => {
	const state = room(name); state.loads++; return state.timeline.slice();
}, { merge: 'latest', max: 50 });

export const whole = live.stream((ctx, name) => 'gap-set:' + name, (_ctx, name) => {
	const state = room(name); state.loads++; return state.whole;
}, { merge: 'set' });

export const emit = live((ctx, name, kind, id, value) => {
	const state = room(name), row = { id, value };
	if (kind === 'latest') state.timeline.push(row);
	else if (kind === 'set') state.whole = row;
	else throw new LiveError('VALIDATION', 'Unknown fixture stream kind');
	ctx.publish((kind === 'latest' ? 'gap-latest:' : 'gap-set:') + name, 'set', row);
	return row;
});

export const queued = live.idempotent({}, (ctx, name, id, fail = false) => {
	if (fail === 'busy') throw new LiveError('IDEMPOTENCY_CAPACITY', 'Try again later', { retryAfter: 60_000 });
	if (fail) throw new LiveError('TEST_FAIL', 'Fixture queue refusal', { details: { id } });
	const state = room(name), row = { id, value: id, version: ++state.version };
	state.rows.set(id, row); state.effects++;
	ctx.publish('gap:' + name, 'created', row);
	return row;
});

export const journal = live.stream((ctx, name) => 'journal:' + name, (_ctx, name) => {
	const state = room(name);
	state.loads++;
	return state.timeline.slice();
}, {
	merge: 'crud', key: 'id',
	delta: { fromSeq: (seq, _ctx, name) => room(name).timeline.filter(row => row.id > seq)
		.map(data => ({ seq: data.id, event: 'created', data })) }
});

export const append = live((ctx, name, id) => {
	const data = { id };
	room(name).timeline.push(data);
	ctx.publish('journal:' + name, 'created', data, { seq: id });
	return data;
});
