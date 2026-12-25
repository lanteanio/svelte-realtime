import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, message, close, unsubscribe, __register } from '../server.js';
import { __rpc, __stream, configure } from '../client.js';
import { connect } from './helpers/ws-client.js';

// Runs the examples of the README section with the real client against a real
// server that keeps the id it is sent, and looks at the list of the sender.

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const section = readme.slice(readme.indexOf('## Optimistic updates'), readme.indexOf('## Stream pagination'));
const examples = [...section.matchAll(/```(?:js|svelte)\n([\s\S]*?)```/g)]
	.map((match) => match[1].replace(/<\/?script>/g, '').replace(/^\s*import .*$/gm, ''))
	.filter((code) => /await/.test(code) && !code.includes('...callArgs'));

const AsyncFunction = (async () => {}).constructor;
const rows = { todos: [], messages: [] };
let server;
let secondTab;

function register(topic, add) {
	__register(`docs/${topic}`, live.stream(topic, () => rows[topic], { merge: 'crud', key: 'id' }));
	__register(`docs/${add}`, live(async (ctx, row) => {
		// The event goes out before the answer, as in the README's own handlers.
		const saved = { id: row.id, text: row.text, saved: true };
		rows[topic].push(saved);
		ctx.publish(topic, 'created', saved);
		return saved;
	}));
}

/** The value of a store once `ready` holds. */
function settled(store, ready) {
	return new Promise((resolve, reject) => {
		let last;
		const timer = setTimeout(() => { stop(); reject(new Error('the store stayed at ' + JSON.stringify(last))); }, 3000);
		const stop = store.subscribe((value) => {
			last = value;
			if (ready(value)) {
				clearTimeout(timer);
				queueMicrotask(() => stop());
				resolve(value);
			}
		});
	});
}

beforeAll(async () => {
	register('todos', 'addTodo');
	register('messages', 'sendMessage');
	__register('docs/removeTodo', live(async (ctx, id) => {
		rows.todos = rows.todos.filter((row) => row.id !== id);
		ctx.publish('todos', 'deleted', { id });
	}));
	server = await createTestServer({ handler: { upgrade: () => ({ id: 'u1' }), message, close, unsubscribe } });
	configure({ url: server.url.replace(/^http/, 'ws') + '/ws' });
	secondTab = await connect(server.url);
	await secondTab.subscribe('docs/todos');
	await secondTab.subscribe('docs/messages');
});
afterAll(async () => {
	await secondTab?.close();
	await server?.close();
});

describe('the optimistic examples of the README', () => {
	it('are all found', () => {
		expect(examples.length).toBe(5);
		expect(section).not.toMatch(/tempId|temp-/);
	});

	for (const [index, code] of examples.entries()) {
		it('example ' + (index + 1) + ' shows each row once', async () => {
			const stores = {
				todos: __stream('docs/todos', { merge: 'crud', key: 'id' }),
				messages: __stream('docs/messages', { merge: 'crud', key: 'id' })
			};
			const list = code.includes('messages') ? 'messages' : 'todos';
			const store = stores[list];
			let latest;
			const stop = store.subscribe((value) => { latest = value; });
			await settled(store, (value) => value?.length === rows[list].length);
			const before = rows[list].length;
			const eventsBefore = secondTab.events.filter((e) => e.topic === list && e.event === 'created').length;

			const names = { ...stores, text: 'milk', addTodo: __rpc('docs/addTodo'), removeTodo: __rpc('docs/removeTodo'), sendMessage: __rpc('docs/sendMessage') };
			const run = new AsyncFunction(...Object.keys(names), code + (code.includes('function add(') ? '\nawait add(text);' : ''));
			await run(...Object.values(names));

			// One more round trip, so that every event of the example has arrived.
			await __rpc('docs/removeTodo')('nobody');
			const sent = secondTab.events.filter((e) => e.topic === list && e.event === 'created').length - eventsBefore;
			expect(sent).toBeGreaterThan(0);
			expect(rows[list].length).toBe(before + sent - (code.includes('removeTodo') ? 1 : 0));
			expect(latest).toEqual(rows[list]);
			stop();
		});
	}
});
