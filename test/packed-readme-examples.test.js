import { resolveNpmCli } from '../scripts/npm-cli.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compile } from 'svelte/compiler';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { collectExamples } from '../scripts/check-doc-code.js';

const root = fileURLToPath(new URL('..', import.meta.url));
let temp;
let consumer;
let installed;
let blocks;
beforeAll(() => {
	temp = mkdtempSync(join(tmpdir(), 'realtime-readme-'));
	const npm = resolveNpmCli();
	const packed = JSON.parse(execFileSync(process.execPath, [npm, 'pack', '--json', '--pack-destination', temp], { cwd: root, encoding: 'utf8', timeout: 120000 }));
	consumer = join(temp, 'consumer');
	installed = join(consumer, 'node_modules/svelte-realtime');
	mkdirSync(installed, { recursive: true });
	execFileSync('tar', ['-xzf', packed[0].filename, '-C', 'consumer/node_modules/svelte-realtime', '--strip-components=1'], { cwd: temp, timeout: 120000 });
	writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
	// Reuse installed dependencies; the package under test is always the tarball.
	for (const entry of readdirSync(join(root, 'node_modules'))) {
		if (entry.startsWith('.') || entry === 'svelte-realtime') continue;
		symlinkSync(join(root, 'node_modules', entry), join(consumer, 'node_modules', entry), 'junction');
	}
	const examples = collectExamples(installed);
	expect(examples.errors, examples.errors.join('\n')).toEqual([]);
	blocks = examples.blocks;
}, 180000);
afterAll(() => { if (temp) rmSync(temp, { recursive: true, force: true }); });

it('executes every runnable documentation fence through packed public exports', () => {
	const failures = [];
	for (const [index, block] of blocks.entries()) {
		if (block.classification !== 'runnable') continue;
		const file = join(consumer, `example-${index}.mjs`);
		const source = block.language === 'ts' ? ts.transpileModule(block.content, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText : block.content;
		writeFileSync(file, source);
		try { execFileSync(process.execPath, [file], { cwd: consumer, encoding: 'utf8', timeout: 10000, stdio: 'pipe' }); }
		catch (error) { failures.push(`${block.document}:${block.line} ${block.section}: ${(error.stderr || error.message).toString().slice(0, 1200)}`); }
	}
	expect(failures, failures.join('\n\n')).toEqual([]);
}, 180000);

it('runs merge, connection and dynamic derived examples with the packed server and rendered Svelte views', () => {
	const tutorialDir = join(consumer, 'merge-tutorial');
	mkdirSync(tutorialDir);
	const merge = name => blocks.filter(block => block.section.startsWith('Merge strategies > ' + name));
	const connection = blocks.filter(block => block.section === 'Connection state stores');
	const component = (name, source, imports = '') => {
		const { js } = compile(source, { filename: name + '.svelte', generate: 'server' });
		writeFileSync(join(tutorialDir, name + '.mjs'), imports + js.code);
	};

	// Provide only the application-specific components and the $live module
	// aliases around the unmodified Svelte snippets. Populate the stores from
	// the subscriptions below, after the tutorial handlers have published.
	component('Banner', '<script>let { children } = $props();</script><div role="alert">{@render children()}</div>');
	component('Spinner', '<progress></progress>');
	const imports = "import Banner from './Banner.mjs'; import Spinner from './Spinner.mjs';\n";
	const [connectionView, degradationView] = connection.filter(block => block.language === 'svelte');
	component('Connection', connectionView.content, imports);
	component('Degradation', degradationView.content, imports);
	writeFileSync(join(tutorialDir, 'topic.mjs'), connection.find(block => block.language === 'js').content);
	component('Todos', merge('crud').find(block => block.language === 'svelte').content);
	component('PresenceView', merge('presence').find(block => block.language === 'svelte').content);
	const dynamic = blocks.filter(block => block.section === 'Derived streams > Dynamic derived streams');
	component('DashboardView', dynamic.find(block => block.language === 'svelte').content);
	writeFileSync(join(tutorialDir, 'dashboard.mjs'), "import { live } from 'svelte-realtime/server';\n" + dynamic.find(block => block.language === 'js').content);
	const aliases = join(tutorialDir, 'node_modules', '$live');
	mkdirSync(aliases, { recursive: true });
	writeFileSync(join(aliases, 'package.json'), JSON.stringify({ type: 'module', exports: { './todos': './todos.js', './room': './room.js', './dashboard': './dashboard.js' } }));
	writeFileSync(join(aliases, 'dashboard.js'), "export * from '../../dashboard-ssr.mjs';");
	writeFileSync(join(aliases, 'todos.js'), "export { todos } from '../../views.mjs'; export { addTodo } from '../../crud.mjs';");
	writeFileSync(join(aliases, 'room.js'), "export { presence } from '../../views.mjs';");
	writeFileSync(join(tutorialDir, 'views.mjs'), `
import { __stream } from 'svelte-realtime/client';
export const todos = __stream('todos/todos', { merge: 'crud' });
export const presence = __stream('room/presence', { merge: 'presence' }, true);
`);
	for (const name of ['crud', 'latest', 'set', 'presence', 'cursor']) {
		const snippet = merge(name).find(block => block.language === 'js');
		const imports = "import { live } from 'svelte-realtime/server';\nimport { db } from './db.mjs';\n";
		writeFileSync(join(tutorialDir, name + '.mjs'), imports + snippet.content);
	}

	const dbFile = join(tutorialDir, 'db.mjs');
	writeFileSync(dbFile, `
export const rows = [];
export const db = {
	todos: {
		all: async () => rows.slice(),
		insert: async ({ text }) => {
			const todo = { id: rows.length + 1, text };
			rows.push(todo);
			return todo;
		}
	},
	activity: {
		recent: async (limit) => [{ id: 1, limit }]
	}
};
`);

	const runner = join(tutorialDir, 'run.mjs');
	writeFileSync(runner, String.raw`
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createTestEnv } from 'svelte-realtime/testing';
import { render } from 'svelte/server';
import { _generateSsrStubs } from '../node_modules/svelte-realtime/src/vite/codegen-ssr.js';
import Todos from './Todos.mjs';
import Presence from './PresenceView.mjs';
import Connection from './Connection.mjs';
import Degradation from './Degradation.mjs';
import './topic.mjs';
import { todos, presence } from './views.mjs';
import * as crudMod from './crud.mjs';
import * as latestMod from './latest.mjs';
import * as setMod from './set.mjs';
import * as presenceMod from './presence.mjs';
import * as cursorMod from './cursor.mjs';

const view = (Component, props = {}) => render(Component, { props }).body;
writeFileSync('dashboard-ssr.mjs', _generateSsrStubs('./dashboard.mjs', 'dashboard'));
const { default: Dashboard } = await import('./DashboardView.mjs');
assert.match(view(Dashboard, { orgId: 'example' }), /Members:/);
assert.match(view(Connection), /Connecting/);
assert.doesNotMatch(view(Degradation), /role="alert"/);
const env = createTestEnv();
try {
	env.register('todos', crudMod);
	env.register('activity', latestMod);
	env.register('stats', setMod);
	env.register('room', presenceMod);
	env.register('cursors', cursorMod);

	const client = env.connect({ id: 'u1', name: 'Ada', color: '#09f' });

	const todosSub = client.subscribe('todos/todos');
	await todosSub.waitFor((value) => Array.isArray(value));
	const created = await client.call('todos/addTodo', 'ship');
	assert.deepEqual(created, { id: 1, text: 'ship' });
	assert.equal(todosSub.events.at(-1)?.event, 'created');
	assert.deepEqual(todosSub.events.at(-1)?.data, { id: 1, text: 'ship' });

	todos.hydrate(todosSub.value);
	assert.match(view(Todos), /<p>ship<\/p>/);

	const activitySub = client.subscribe('activity/activity');
	const statsSub = client.subscribe('stats/stats');
	const presenceSub = client.subscribe('room/presence', 'r1');
	const cursorSub = client.subscribe('cursors/cursors', 'd1');

	assert.deepEqual(await activitySub.waitFor((value) => Array.isArray(value)), [{ id: 1, limit: 100 }]);
	assert.deepEqual(await statsSub.waitFor((value) => value != null), { users: 42, messages: 1337 });
	await presenceSub.waitFor((value) => Array.isArray(value));
	await cursorSub.waitFor((value) => Array.isArray(value));

	await client.call('room/join', 'r1');
	assert.equal(presenceSub.events.at(-1)?.event, 'join');
	assert.deepEqual(presenceSub.events.at(-1)?.data, { key: 'u1', name: 'Ada' });

	presence('r1').hydrate(presenceSub.value);
	assert.match(view(Presence, { data: { roomId: 'r1' } }), /<span>Ada<\/span>/);

	await client.call('cursors/moveCursor', 'd1', 12, 34);
	assert.equal(cursorSub.events.at(-1)?.event, 'update');
	assert.deepEqual(cursorSub.events.at(-1)?.data, { key: 'u1', x: 12, y: 34, color: '#09f' });
} finally {
	env.cleanup();
}
`);
	execFileSync(process.execPath, [runner], { cwd: tutorialDir, encoding: 'utf8', timeout: 15000, stdio: 'pipe' });
}, 60000);
