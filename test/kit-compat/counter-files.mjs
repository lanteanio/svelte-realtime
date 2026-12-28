import assert from 'node:assert/strict';
import { inventoryMarkdown } from '../../scripts/check-doc-code.js';

export function counterFiles(manual) {
	const document = 'docs/manual-setup.md';
	const examples = inventoryMarkdown(manual, document);
	return [
		['src/live/counter.js', '// src/live/counter.js', 'js'],
		['src/routes/+page.svelte', '<!-- src/routes/+page.svelte -->', 'svelte']
	].map(([file, marker, language]) => {
		const matches = examples.filter(block => block.language === language && block.content.split('\n', 1)[0].trim() === marker);
		assert.equal(matches.length, 1, document + ': expected one example for ' + file + ', found ' + matches.length);
		return [file, matches[0].content];
	});
}
