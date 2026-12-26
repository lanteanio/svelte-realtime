// A room with `selections: 'crdt'` over a shared text: what the others are
// shown when somebody types exactly where a person's caret stands. Every tab
// has a connection, a document replica and a room view of its own, made by the
// generated client of one live file, against the real server.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';
import { afterEach, expect, it } from 'vitest';
import * as serverExports from '../src/server.js';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { adapterNewerThan } from './helpers/adapter-features.js';
import { cleanups, openTab, start, stopAll } from './helpers/example-app.js';

const { __register, _resetCrdt, live } = serverExports;
const root = resolve(import.meta.dirname, '..');
const probes = resolve(import.meta.dirname, '__shared_caret_rune__');
const url = (path) => JSON.stringify(pathToFileURL(resolve(root, path)).href);

afterEach(async () => {
	await stopAll();
	_resetCrdt();
	rmSync(probes, { recursive: true, force: true });
});

const collab = `
export const notes = live.doc({ topic: (ctx, id) => 'notes:' + id, topicArgs: 1, guard: () => true });
export const board = live.multiplayer({
	topic: (ctx, id) => 'board:' + id, topicArgs: 1,
	init: async () => [], presence: (ctx) => ({ name: ctx.user.name }), selections: 'crdt'
});
`;

/** Compile a shipped rune module of the client for the browser. */
async function runes(directory, file) {
	const { js } = compileModule(readFileSync(resolve(root, 'src', file), 'utf8'), { filename: file, generate: 'client' });
	const out = resolve(directory, file.replace('.svelte', ''));
	writeFileSync(out, js.code
		.replace(/(['"])\.\/([\w/-]+\.js)\1/g, (_match, _quote, path) => url('src/' + path))
		.replace(/(['"])svelte\/reactivity\1/g, url('node_modules/svelte/src/reactivity/index-client.js'))
		.replace(/from (['"])svelte\1/g, 'from ' + url('node_modules/svelte/src/index-client.js')));
	return import(pathToFileURL(out).href);
}

/** The page of one person: the document and the room, bound to each other. */
async function join(server, user) {
	const { disconnect, watch, ...client } = await openTab(server, user);
	mkdirSync(probes, { recursive: true });
	const directory = mkdtempSync(resolve(probes, 'tab-'));
	const { createCrdtChannel } = await import('svelte-adapter-uws/plugins/crdt/channel');
	const { _acquireDoc } = await runes(directory, 'client-doc.svelte.js');
	const { MultiplayerRoom, localKeySource } = await runes(directory, 'client-multiplayer.svelte.js');
	const file = resolve(directory, 'collab.js');
	writeFileSync(file, "// realtime-allow-public\nimport { live } from 'svelte-realtime/server';\n" + collab);
	const generated = _generateClientStubs(file, 'collab', 'src/live')
		.replace(/^(import|export \{).*$/gm, '').replace(/^export const /gm, 'const ').replace(/^if \(import\.meta\.hot\).*$/gm, '');
	const names = { ...client, createCrdtChannel, _acquireDoc, MultiplayerRoom, localKeySource };
	const { notes, board } = new Function(...Object.keys(names), generated + '\nreturn { notes, board };')(...Object.values(names));
	board.identify(user);
	const doc = notes.doc('n1');
	const room = board.room('n1');
	room.bindDoc(doc);
	cleanups.push(() => { room.destroy(); doc.destroy(); });
	const text = doc.text('body');
	await expect.poll(() => doc.synced).toBe(true);
	return { room, text, read: () => text.toString() };
}

// Through this version a caret became a selection of what others typed there.
it.runIf(adapterNewerThan('0.6.0-next.99'))('shows a caret where others type as a caret, and a selection without their text', async () => {
	const { notes, board } = new Function('live', collab.replace(/export const /g, 'const ') + 'return { notes, board };')(live);
	__register('collab/notes/__doc/sync', notes.__docSync, 'collab');
	__register('collab/notes/__doc/update', notes.__docUpdate, 'collab');
	__register('collab/notes/__doc/close', notes.__docClose, 'collab');
	__register('collab/board/__data', live.public(board.__dataStream), 'collab');
	__register('collab/board/__presence', live.public(board.__presenceStream), 'collab');
	__register('collab/board/__presence/update', live.public(board.__presenceUpdate), 'collab');
	const server = await start();
	const ann = await join(server, 'ann');
	const bob = await join(server, 'bob');
	const eve = await join(server, 'eve');
	/** Bob types, and the page of Eve has his text. */
	const type = async (index, words, result) => {
		bob.text.insert(index, words);
		await expect.poll(eve.read).toBe(result);
		await expect.poll(ann.read).toBe(result);
	};
	const shown = () => eve.room.selections.ann;

	await type(0, 'hello world', 'hello world');
	ann.room.setSelection({ field: 'body', start: 5, end: 5 });
	await expect.poll(shown).toEqual({ field: 'body', start: 5, end: 5 });
	await type(0, 'Oh, ', 'Oh, hello world');
	expect(shown()).toEqual({ field: 'body', start: 9, end: 9 });
	await type(9, ', dear', 'Oh, hello, dear world');
	expect(shown()).toEqual({ field: 'body', start: 9, end: 9 });

	// The end of the text, where two people write most often.
	ann.room.setSelection({ field: 'body', start: 21, end: 21 });
	await expect.poll(shown).toEqual({ field: 'body', start: 21, end: 21 });
	await type(21, '. How are you?', 'Oh, hello, dear world. How are you?');
	expect(shown()).toEqual({ field: 'body', start: 21, end: 21 });

	// "world", given from its end to its start as a browser reports it.
	ann.room.setSelection({ field: 'body', start: 21, end: 16 });
	await expect.poll(shown).toEqual({ field: 'body', start: 16, end: 21 });
	await type(16, 'big ', 'Oh, hello, dear big world. How are you?');
	expect(shown()).toEqual({ field: 'body', start: 20, end: 25 });
	await type(25, '!', 'Oh, hello, dear big world!. How are you?');
	expect(shown()).toEqual({ field: 'body', start: 20, end: 25 });
}, 30_000);
