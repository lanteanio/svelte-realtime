import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { findExample, runExample } from './helpers/doc-example.js';

const example = findExample('docs/shared-documents.md', 'function difference(');
const app = {
	$props: () => ({ noteId: 'n1' }), $derived: (value) => value, $effect: () => {}, $state: (value) => value
};
const load = () => runExample(example, { '$live/notes': { notes: { doc: () => ({ text: () => ({ value: '' }) }) } } }, app, ['difference', 'follow']);
const apply = (text, { start, end, content }) => text.slice(0, start) + content + text.slice(end);

it('is the component that the browser test uses', () => {
	const component = readFileSync(new URL('./fixture/src/routes/note/Note.svelte', import.meta.url), 'utf8');
	expect(example.content).toBe(component.replaceAll('\r\n', '\n'));
});

it('finds changes that lead from one text to the other without cutting a character', async () => {
	const { difference } = await load();
	let seed = 1;
	const random = (limit) => (seed = seed * 48271 % 2147483647) % limit;
	const characters = ['a', 'b', '\n', '\u{1f600}', '\u{1f601}', '\u{1f680}', '\u{20200}'];
	const word = () => Array.from({ length: random(6) }, () => characters[random(characters.length)]).join('');
	for (let round = 0; round < 20000; round++) {
		const from = word();
		const to = word();
		const change = difference(from, to);
		const where = JSON.stringify({ from, to, change });
		expect(apply(from, change), where).toBe(to);
		for (const part of [from.slice(0, change.start), from.slice(change.start, change.end), from.slice(change.end), change.content]) {
			expect(part.isWellFormed(), where).toBe(true);
		}
	}
	expect(difference('\u{1f600}\u{1f601}', '\u{1f601}')).toEqual({ start: 0, end: 2, content: '' });
});

it.each([
	['an insert in front', { start: 3, end: 5 }, { start: 0, end: 0, content: 'xy' }, { start: 5, end: 7 }],
	['an insert behind', { start: 3, end: 5 }, { start: 6, end: 6, content: 'xy' }, { start: 3, end: 5 }],
	['an insert at the caret', { start: 3, end: 3 }, { start: 3, end: 3, content: 'xy' }, { start: 3, end: 3 }],
	['an insert at the start of a selection', { start: 3, end: 5 }, { start: 3, end: 3, content: 'xy' }, { start: 5, end: 7 }],
	['an insert at the end of a selection', { start: 3, end: 5 }, { start: 5, end: 5, content: 'xy' }, { start: 3, end: 5 }],
	['an insert inside a selection', { start: 3, end: 5 }, { start: 4, end: 4, content: 'xy' }, { start: 3, end: 7 }],
	['a deletion in front', { start: 3, end: 5 }, { start: 0, end: 2, content: '' }, { start: 1, end: 3 }],
	['a deletion of all', { start: 3, end: 5 }, { start: 0, end: 9, content: '' }, { start: 0, end: 0 }]
])('keeps a selection after %s', async (_, range, change, expected) => {
	const { follow } = await load();
	expect(follow(range, change)).toEqual(expected);
});
