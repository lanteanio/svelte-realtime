// Runs every `upgrade` hook printed in the guides and in the type comments on
// a real server. A hook that asks a session lookup has to turn away a visitor
// the lookup does not know, whether the lookup answers null, undefined or a
// promise. Testing a promise accepts everybody, and svelte-adapter-uws up to
// 0.6.0-next.99 accepts the answer null or undefined as well.

import { readFileSync } from 'node:fs';
import { get } from 'node:http';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import MarkdownIt from 'markdown-it';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { documentationFiles } from '../scripts/documentation-files.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = [...documentationFiles(root), 'src/server.d.ts', 'src/server.js', 'src/server/cron-engine.js'];

// The names the examples use for the lookup an application brings along.
const LOOKUPS = ['validateSession', 'validateToken', 'findUser'];
// What else the hook of the revocation guide waits for.
const AROUND = { starting: Promise.resolve(), registry: { ready: async () => true } };
const known = { userId: 'u1', id: 'u1', name: 'Ann', tenantId: 't1' };

/** Every node of a syntax tree. */
function* nodes(node) {
	if (!node || typeof node.type !== 'string') return;
	yield node;
	for (const key of Object.keys(node)) {
		const value = node[key];
		if (Array.isArray(value)) for (const item of value) yield* nodes(item);
		else if (value && typeof value === 'object') yield* nodes(value);
	}
}

/** The `upgrade` hooks of one code block, each as the source of a function expression. */
function upgradeHooks(code, language) {
	let tree;
	try {
		tree = parse(code, { sourceType: 'module', plugins: language === 'ts' ? ['typescript'] : [] });
	} catch {
		// A fragment may not parse. One that declares the hook has to.
		return /\bfunction\s+upgrade\b|\bupgrade\s*:\s*(?:async\b|function\b|\()/.test(code) ? null : [];
	}
	const found = [];
	for (const node of nodes(tree.program)) {
		const named = (key) => key && (key.name === 'upgrade' || key.value === 'upgrade');
		if (node.type === 'FunctionDeclaration' && named(node.id)) found.push('(' + code.slice(node.start, node.end) + ')');
		else if (node.type === 'ObjectProperty' && named(node.key) && /Function/.test(node.value.type)) found.push('(' + code.slice(node.value.start, node.value.end) + ')');
		else if (node.type === 'ObjectMethod' && named(node.key)) found.push('({ ' + code.slice(node.start, node.end) + ' }).upgrade');
	}
	return language === 'ts' ? found.map((source) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText.replace(/;\s*$/, '')) : found;
}

const examples = [];
for (const file of files) {
	const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
	const markdown = file.endsWith('.md') ? source : [...source.matchAll(/\/\*\*[\s\S]*?\*\//g)]
		.map((match) => match[0].replace(/^\s*\* ?/gm, '')).join('\n');
	let index = 0;
	for (const block of new MarkdownIt().parse(markdown, {})) {
		const language = block.info?.trim();
		if (block.type !== 'fence' || !['js', 'ts'].includes(language)) continue;
		const hooks = upgradeHooks(block.content, language);
		if (hooks === null) {
			examples.push({ name: file + ' #' + ++index, unreadable: true });
			continue;
		}
		for (const hook of hooks) {
			// A hook that reads nothing of the request admits everybody on purpose.
			if (!/\b(?:cookies|headers|url)\b/.test(hook)) continue;
			examples.push({ name: file + ' #' + ++index, hook });
		}
	}
}

/** The HTTP status a WebSocket handshake gets. */
function handshake(url, cookie) {
	return new Promise((resolve, reject) => {
		const request = get(url, {
			headers: {
				connection: 'Upgrade',
				upgrade: 'websocket',
				origin: new URL(url).origin,
				'sec-websocket-version': '13',
				'sec-websocket-key': randomBytes(16).toString('base64'),
				...(cookie ? { cookie } : {})
			}
		});
		request.on('upgrade', (_response, socket) => { socket.destroy(); resolve(101); });
		request.on('response', (response) => { response.resume(); resolve(response.statusCode); });
		request.on('error', reject);
	});
}

const servers = [];
afterAll(() => Promise.all(servers.map((server) => server.close())));

it('finds the upgrade hooks of the guides and of the type comments', () => {
	expect(examples.filter((example) => example.unreadable).map((example) => example.name)).toEqual([]);
	const found = new Set(examples.map((example) => example.name.replace(/ #\d+$/, '')));
	expect([...found]).toEqual(expect.arrayContaining(['docs/connection-hooks.md', 'docs/redis.md', 'src/server.d.ts', 'src/server.js']));
});

describe.each(examples.filter((example) => example.hook))('the upgrade hook printed in $name', ({ hook }) => {
	let lookup = () => null;
	let server;

	async function start() {
		if (server) return server;
		expect(LOOKUPS.filter((name) => hook.includes(name)), 'the hook reads the request, so it asks a lookup this test knows').not.toEqual([]);
		const upgrade = new Function(...LOOKUPS, ...Object.keys(AROUND), 'return ' + hook)(...LOOKUPS.map(() => (key) => lookup(key)), ...Object.values(AROUND));
		server = await createTestServer({ handler: { upgrade } });
		servers.push(server);
		return server;
	}

	it.each([
		['answers null', () => null],
		['answers undefined', () => undefined],
		['is async', async () => null]
	])('turns away a visitor nobody knows when the lookup %s', async (_kind, answer) => {
		const { url } = await start();
		lookup = answer;
		expect({
			'no cookie': await handshake(url + '/ws'),
			'made-up cookie': await handshake(url + '/ws', 'session_id=made-up; session=made-up'),
			'made-up token': await handshake(url + '/ws?token=made-up')
		}).toEqual({ 'no cookie': 401, 'made-up cookie': 401, 'made-up token': 401 });
	});

	it.each([
		['at once', () => known],
		['async', async () => known]
	])('admits a known session when the lookup answers %s', async (_kind, answer) => {
		const { url } = await start();
		lookup = answer;
		expect(await handshake(url + '/ws?token=good', 'session_id=good; session=good')).toBe(101);
	});
});
