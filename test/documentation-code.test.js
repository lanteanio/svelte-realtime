import { describe, expect, it } from 'vitest';
import { checkReadmeExamples, classifyBlock, classifyReadme, inventoryMarkdown, syntaxProblem, typeCheckProblem } from '../scripts/check-doc-code.js';
const block = (language, content) => inventoryMarkdown('```' + language + '\n' + content + '\n```')[0];

describe('README example verification', () => {
	it('discovers edited commands and each runnable example directly in the current Markdown', () => {
		const snippet = '~~~js\nconsole.log(2);\n~~~';
		const source = ['# Install', '~~~bash\nnpm install app plugin\n~~~', '## New heading', snippet, snippet].join('\n');
		const { blocks, errors } = checkReadmeExamples(source);
		expect(errors).toEqual([]);
		expect(blocks.map(example => [example.classification, example.line])).toEqual([
			['command', 2], ['runnable', 6], ['runnable', 9]
		]);
		expect(blocks[1]).toMatchObject({ section: 'Install > New heading', content: 'console.log(2);\n' });
		expect(checkReadmeExamples(snippet).errors).toEqual([]);
	});
	it('reports actual syntax errors at their source line and accepts marked excerpts', () => {
		const excerpt = '~~~js\nreturn value;\n~~~';
		expect(checkReadmeExamples('# Guide\n' + excerpt).errors.join('\n')).toContain('README.md:2: acorn failed');
		const marked = '<!-- doc-code: fragment reason="Function body excerpt." -->\n' + excerpt;
		expect(checkReadmeExamples(marked + '\n' + marked).errors).toEqual([]);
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
		const { blocks, errors } = checkReadmeExamples(source);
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
		expect(classifyReadme(source).blocks[0].classification).toBe('runnable');
		const missing = source.replace(imported, '');
		expect(classifyReadme(missing).errors.join('\n')).toContain('package exports need imports');
		const supplied = classifyReadme('<!-- doc-code: ambient names="LiveError" -->\n' + missing);
		expect(supplied.errors).toEqual([]);
		expect(supplied.blocks[0].classification).toBe('syntax');
	});
	it('keeps JavaScript that needs application bindings out of the Node runner', () => {
		const { blocks } = classifyReadme('~~~js\nconsole.log(currentUser);\n~~~');
		expect(blocks[0]).toMatchObject({ classification: 'syntax', reason: expect.stringContaining('currentUser') });
	});
});
