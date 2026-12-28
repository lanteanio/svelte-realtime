import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { counterFiles } from './kit-compat/counter-files.mjs';
import { checkExamples, checkTypeDocs, classifyBlock, classifyMarkdown, collectExamples, inventoryMarkdown, syntaxProblem, typeCheckProblem } from '../scripts/check-doc-code.js';
const root = fileURLToPath(new URL('..', import.meta.url));
const block = (language, content) => inventoryMarkdown('```' + language + '\n' + content + '\n```')[0];

describe('Documentation example verification', () => {
	it('uses each file from the manual counter exactly once', () => {
		const guide = readFileSync(join(root, 'docs/manual-setup.md'), 'utf8');
		const files = counterFiles(guide);
		expect(files.map(([name]) => name)).toEqual(['src/live/counter.js', 'src/routes/+page.svelte']);
		for (const [file, content] of files) {
			expect(guide.replaceAll('\r\n', '\n')).toContain(content);
			expect(() => counterFiles(guide.replace(file, file + '.old'))).toThrow(file + ', found 0');
			const fence = file.endsWith('.js') ? 'js' : 'svelte';
			expect(() => counterFiles(guide + '\n~~~' + fence + '\n' + content + '\n~~~')).toThrow(file + ', found 2');
			expect(() => counterFiles(guide + '\n~~~ts\n' + content + '\n~~~')).toThrow(file + ', found 2');
			const marker = content.split('\n')[0];
			const normalized = guide.replaceAll('\r\n', '\n');
			expect(() => counterFiles(normalized.replace(content, marker + '\n'))).toThrow('empty example for ' + file);
			const wrong = normalized.replace('```' + fence + '\n' + marker, '```ts\n' + marker);
			expect(() => counterFiles(wrong)).toThrow('expected ' + fence + ' for ' + file);
		}
	});
	it('discovers edited commands and each runnable example directly in the current Markdown', () => {
		const snippet = '~~~js\nconsole.log(2);\n~~~';
		const source = ['# Install', '~~~bash\nnpm install app plugin\n~~~', '## New heading', snippet, snippet].join('\n');
		const { blocks, errors } = checkExamples(source);
		expect(errors).toEqual([]);
		expect(blocks.map(example => [example.classification, example.line])).toEqual([
			['command', 2], ['runnable', 6], ['runnable', 9]
		]);
		expect(blocks[1]).toMatchObject({ section: 'Install > New heading', content: 'console.log(2);\n' });
		expect(checkExamples(snippet).errors).toEqual([]);
	});
	it('reports actual syntax errors at their source line and accepts marked excerpts', () => {
		const excerpt = '~~~js\nreturn value;\n~~~';
		expect(checkExamples('# Guide\n' + excerpt).errors.join('\n')).toContain('README.md:2: acorn failed');
		const marked = '<!-- doc-code: fragment reason="Function body excerpt." -->\n' + excerpt;
		expect(checkExamples(marked + '\n' + marked).errors).toEqual([]);
	});
	it('compiles Svelte components without claiming they run in Node', () => {
		expect(classifyBlock(block('svelte', '<script>let count = 0;</script><button onclick={() => count++}>{count}</button>')).record).toMatchObject({ classification: 'syntax', reason: 'not runnable: browser-component' });
		expect(syntaxProblem(block('svelte', '{#if true}<p>broken'))).not.toBeNull();
	});
	it('checks state-class examples with the installed Svelte rune declarations', { timeout: 30000 }, () => {
		expect(typeCheckProblem(block('ts', 'export class State { count = $derived(1); }'))).toBeNull();
		expect(typeCheckProblem(block('ts', 'export class State { count: string = $derived(1); }'))).toContain('not assignable');
	});
	it('detects nonexistent package exports and helpers in tutorial context', () => {
		const source = "~~~js\nimport { live, missingHelper } from 'svelte-realtime/server'; import { db } from '$lib/server/db'; live.nonexistentHelper(db);\n~~~";
		const { blocks, errors } = checkExamples(source);
		expect(blocks[0].classification).toBe('tutorial');
		expect(errors.join('\n')).toContain('no declared export missingHelper');
		expect(errors.join('\n')).toContain('nonexistentHelper');
	});
	it('retains type-only external imports as application context', () => {
		const result = classifyBlock(block('ts', "import type { AppConfig } from '$lib/config'; const options: AppConfig = {}; export default options;"));
		expect(result.record).toMatchObject({ classification: 'tutorial', channel: 'app-context' });
	});
	it('reports a missing package import unless the host explicitly supplies it', () => {
		const imported = "import { LiveError } from 'svelte-realtime/server';\n";
		const source = "~~~js\n" + imported + "new LiveError('VALIDATION', 'Invalid input');\n~~~";
		expect(classifyMarkdown(source).blocks[0].classification).toBe('runnable');
		const missing = source.replace(imported, '');
		expect(classifyMarkdown(missing).errors.join('\n')).toContain('package exports need imports');
		const supplied = classifyMarkdown('<!-- doc-code: ambient names="LiveError" -->\n' + missing);
		expect(supplied.errors).toEqual([]);
		expect(supplied.blocks[0].classification).toBe('syntax');
	});
	it('keeps JavaScript that needs application bindings out of the Node runner', () => {
		const { blocks } = classifyMarkdown('~~~js\nconsole.log(currentUser);\n~~~');
		expect(blocks[0]).toMatchObject({ classification: 'syntax', reason: expect.stringContaining('currentUser') });
	});
});

describe('Type-doc example verification', { timeout: 60000 }, () => {
	const comment = (code, language = 'js') => ['/**', ' * Text.', ' *', ' * @example', ' * ```' + language,
		...code.split('\n').map(line => ' * ' + line), ' * ```', ' */'].join('\n');
	const check = (source, document = 'src/server.d.ts') => checkTypeDocs([[document, source]]);

	it('covers the examples of every shipped declaration file and never runs them', () => {
		const { blocks, errors } = collectExamples(root);
		expect(errors).toEqual([]);
		const typeDocs = blocks.filter(({ document }) => document.endsWith('.d.ts'));
		expect(new Set(typeDocs.map(({ document }) => document))).toEqual(new Set([
			'src/client-smooth.d.ts', 'src/client.d.ts', 'src/hooks.d.ts', 'src/server.d.ts',
			'src/testing-client.d.ts', 'src/testing.d.ts', 'src/vite.d.ts'
		]));
		expect(new Set(typeDocs.map(({ language }) => language))).toEqual(new Set(['js', 'svelte', 'ts']));
		expect(typeDocs.some(({ classification }) => classification === 'runnable')).toBe(false);
	});
	it('reports a wrong type-doc example beside the guides', () => {
		const directory = mkdtempSync(join(tmpdir(), 'realtime-examples-'));
		try {
			const files = {
				'package.json': JSON.stringify({ name: 'svelte-realtime', exports: { './server': { types: './src/server.d.ts' } } }),
				'README.md': "~~~js\nimport { gone } from 'svelte-realtime/server';\n~~~\n",
				'docs/guide.md': '# Guide\n',
				'src/server.d.ts': comment("live('rows', 1);") + '\nexport function live(topic: string): void;\n'
			};
			for (const [name, text] of Object.entries(files)) {
				mkdirSync(join(directory, name, '..'), { recursive: true });
				writeFileSync(join(directory, name), text);
			}
			expect(collectExamples(directory, checkExamples).errors).toEqual([
				'README.md:1: svelte-realtime/server has no declared export gone',
				expect.stringContaining('src/server.d.ts:6: typescript failed: TS2554')
			]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
	it('takes package names as imported and other names and modules from the app', () => {
		const { blocks, errors } = check(comment([
			"import { db } from '$lib/server/db';",
			'export const save = live(async (ctx, { title }) => {',
			"  if (!title) throw new LiveError('VALIDATION', 'Title missing');",
			'  return store.insert(await db.map({ title, extra }));',
			'});'
		].join('\n')));
		expect(errors).toEqual([]);
		expect(blocks).toMatchObject([{ document: 'src/server.d.ts', line: 5, language: 'js' }]);
	});
	it.each([
		['a default export', 'export default live(async () => 1);', '6: $live exposes named exports only'],
		['a wrapped default export', "\nexport default pipe(live.stream('rows', load), pipe.limit(1));", '7: $live exposes named exports only'],
		['a default export of a name', "const rows = live.stream('rows', load);\nconst first = pipe(rows);\nexport default first;", '8: $live exposes named exports only'],
		['a named export as default', 'const save = live(async () => 1);\nexport { save as default };', '7: $live exposes named exports only'],
		['a silenced type check', "// @ts-ignore\nlive.missing('rows');", '5: an example must not silence the type check'],
		['a handler that calls its own export', 'export const save = live.scoped(allowed, async (ctx, input) => save(input));', '6: typescript failed: TS7024'],
		['TypeScript in a js block', 'export function init({ platform }: { platform: Platform }) {}', '5: acorn failed'],
		['a member the package does not have', "live.missing('rows');", "6: typescript failed: TS2339 (column 6): Property 'missing'"],
		['an export the package does not have', "import { missing } from 'svelte-realtime/server';", "6: typescript failed: TS2305 (column 10)"],
		['a subpath the package does not have', "import { live } from 'svelte-realtime/missing';", "6: typescript failed: TS2307"],
		['a wrong option type', "live.channel('rows', { max: '20' });", '6: typescript failed: TS2769'],
		['a placeholder', 'live(async () => { ... });', '5: acorn failed']
	])('reports %s with its line', (_, code, message) => {
		const { errors } = check(comment(code));
		expect(errors.join('\n')).toContain('src/server.d.ts:' + message);
	});
	it('reports every problem of a block and keeps blocks apart', () => {
		const { errors } = check(comment('const a = live.one();\nconst b = live.two();') + '\n' + comment('const a = 1;\nlet b;'));
		expect(errors).toHaveLength(2);
		expect(errors[0]).toContain('src/server.d.ts:6:');
		expect(errors[1]).toContain('src/server.d.ts:7:');
	});
	it('accepts what JavaScript cannot annotate, but not in TypeScript', () => {
		const code = 'export const save = live(async (ctx, input) => add(input.title));\nfunction add(title) { return title; }';
		expect(check(comment(code)).errors).toEqual([]);
		expect(check(comment(code, 'ts')).errors.join()).toContain("'title' implicitly has an 'any' type");
	});
	it('resolves names against the entry of the file and checks svelte imports', () => {
		expect(check(comment('health.subscribe(show);'), 'src/client.d.ts').errors).toEqual([]);
		expect(check(comment("health.missing('x');"), 'src/client.d.ts').errors.join()).toContain('TS2339');
		const svelte = "<script>\n  import { missing } from 'svelte-realtime/client';\n</script>\n<p>{missing}</p>";
		expect(check(comment(svelte, 'svelte'), 'src/client.d.ts').errors.join()).toContain('no declared export missing');
		const member = "<script>\n  import { health } from 'svelte-realtime/client';\n  health.goneMember();\n</script>";
		expect(check(comment(member, 'svelte'), 'src/client.d.ts').errors.join()).toContain('does not mention member goneMember');
	});
	it('refuses an example without a language', () => {
		expect(check(comment('live(', '')).errors).toEqual(['src/server.d.ts:5: name the language of the example']);
		expect(check(comment('Saved', 'text')).errors).toEqual([]);
	});
	it('takes no marker that would exempt an example', () => {
		const source = comment('live(').replace(' * ```js', ' * <!-- doc-code: fragment reason="Excerpt." -->\n * ```js');
		expect(check(source).errors.join()).toContain('type docs take no doc-code marker');
	});
	it('refuses a default live export in the guides too', () => {
		const guide = "~~~js\nimport { live } from 'svelte-realtime/server';\nexport default live(async () => 1);\n~~~";
		expect(checkExamples(guide).errors.join()).toContain('README.md:3: $live exposes named exports only');
		expect(checkExamples('~~~js\nexport default { live: true };\n~~~').errors).toEqual([]);
		expect(checkExamples('~~~js\nconst options = { live: true };\nexport default options;\n~~~').errors).toEqual([]);
	});
});
