import { readFileSync } from 'node:fs';
import * as acorn from 'acorn';
import { inventoryMarkdown, inventoryTypeDocs } from '../../scripts/check-doc-code.js';

const AsyncFunction = (async () => {}).constructor;

/** The one example of a guide or declaration file that contains `text`. */
export function findExample(document, text) {
	const source = readFileSync(new URL('../../' + document, import.meta.url), 'utf8');
	const inventory = document.endsWith('.d.ts') ? inventoryTypeDocs : inventoryMarkdown;
	const found = inventory(source, document).filter(({ content }) => content.includes(text));
	if (found.length !== 1) throw new Error(`${document} has ${found.length} examples with ${JSON.stringify(text)}`);
	return found[0];
}

/**
 * Run an example as it is printed and return its exports.
 *
 * @param {{ content: string, language: string }} example
 * @param {Record<string, any>} modules what its import statements give
 * @param {Record<string, any>} app names the example takes from the app around it, unless it imports them
 * @param {string[]} inner names to return although the example does not export them
 */
export async function runExample(example, modules = {}, app = {}, inner = []) {
	let code = example.content;
	if (example.language === 'svelte') code = /<script[^>]*>([\s\S]*?)<\/script>/.exec(code)[1];
	const program = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
	const exported = [...inner];
	const given = { ...app };
	for (const node of program.body.toReversed()) {
		let replacement;
		if (node.type === 'ImportDeclaration') {
			const module = modules[node.source.value];
			if (!module) throw new Error('No module for ' + node.source.value);
			const names = node.specifiers.map(({ imported, local }) => {
				if (!(imported.name in module)) throw new Error(node.source.value + ' has no ' + imported.name);
				delete given[local.name];
				return `${imported.name}: ${local.name}`;
			});
			replacement = `const { ${names.join(', ')} } = $modules[${node.source.raw}];`;
		} else if (node.type === 'ExportNamedDeclaration') {
			const { declaration } = node;
			for (const { id } of declaration.declarations ?? [declaration]) {
				if (id.type === 'ObjectPattern') exported.push(...id.properties.map(({ value }) => value.name));
				else exported.push(id.name);
			}
			replacement = code.slice(declaration.start, declaration.end);
		} else continue;
		code = code.slice(0, node.start) + replacement + code.slice(node.end);
	}
	return new AsyncFunction('$modules', ...Object.keys(given), `${code}\nreturn { ${exported.join(', ')} };`)(modules, ...Object.values(given));
}
