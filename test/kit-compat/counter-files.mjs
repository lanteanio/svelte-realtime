import assert from 'node:assert/strict';
import { inventoryMarkdown } from '../../scripts/check-doc-code.js';

export function counterFiles(manual) {
	const document = 'docs/manual-setup.md';
	const examples = inventoryMarkdown(manual, document);
	return [
		['src/live/counter.js', '// src/live/counter.js', 'js'],
		['src/routes/+page.svelte', '<!-- src/routes/+page.svelte -->', 'svelte']
	].map(([file, marker, language]) => {
		const matches = examples.filter(block => block.content.split('\n', 1)[0].trim() === marker);
		assert.equal(matches.length, 1, document + ': expected one example for ' + file + ', found ' + matches.length);
		const [example] = matches;
		assert.equal(example.language, language, document + ': expected ' + language + ' for ' + file);
		assert(example.content.slice(example.content.indexOf(marker) + marker.length).trim(), document + ': empty example for ' + file);
		return [file, example.content];
	});
}
