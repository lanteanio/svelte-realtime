import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTestEnv } from '../src/testing.js';
import { unsubscribe } from '../src/server.js';

// Runs the example of docs/merge-strategies.md as it is printed.

const root = resolve(import.meta.dirname, '..');
let dir, env;
beforeEach(async () => {
	const guide = readFileSync(resolve(root, 'docs/merge-strategies.md'), 'utf8').replaceAll('\r\n', '\n');
	const [, code] = /\n## presence\n[^]*?\n```js\n([^]*?)```/.exec(guide);
	dir = mkdtempSync(resolve(root, 'test/__presence_example-'));
	writeFileSync(resolve(dir, 'room.js'), code.replace("'svelte-realtime/server'", JSON.stringify(pathToFileURL(resolve(root, 'src/server.js')).href)));
	env = createTestEnv({ hooks: { unsubscribe } });
	env.register('room', await import(/* @vite-ignore */ pathToFileURL(resolve(dir, 'room.js')).href));
});
afterEach(() => {
	env.cleanup();
	rmSync(dir, { recursive: true, force: true });
});

const settle = () => new Promise((done) => setTimeout(done, 10));
async function open(id) {
	const tab = env.connect({ id, name: id.toUpperCase() });
	const users = tab.subscribe('room/presence', '1');
	await settle();
	return { close: async () => { tab.disconnect(); await settle(); }, names: () => users.value.map(({ name }) => name).sort() };
}

it('shows every visitor the same people, and removes one with the last tab', async () => {
	const ann = await open('ann'), bob = await open('bob'), cid = await open('cid');
	for (const tab of [ann, bob, cid]) expect(tab.names()).toEqual(['ANN', 'BOB', 'CID']);
	const second = await open('ann');
	expect(second.names()).toEqual(['ANN', 'BOB', 'CID']);
	await second.close();
	for (const tab of [ann, bob, cid]) expect(tab.names()).toEqual(['ANN', 'BOB', 'CID']);
	await ann.close();
	for (const tab of [bob, cid]) expect(tab.names()).toEqual(['BOB', 'CID']);
	await cid.close();
	const again = await open('ann');
	for (const tab of [bob, again]) expect(tab.names()).toEqual(['ANN', 'BOB']);
});
