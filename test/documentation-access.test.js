import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Sentences that offer pipe.filter for events. It filters the first load only. */
function filterAdvice(source) {
	const text = source.replace(/^\s*(?:\/\/|\/?\*+\/?|[|>-])/gm, ' ').replace(/\s+/g, ' ');
	return text.split(/(?<=[.!?:;])\s/).filter((sentence) =>
		/pipe\.filter/.test(sentence) && /\bevents?\b|\bpublish|\blive (?:rows|updates)/i.test(sentence) && /\buse\b|\bwith\b|\bvia\b/i.test(sentence));
}

it('recognizes advice to filter events with pipe.filter', () => {
	expect(filterAdvice('/**\n * Checked once. For per-event filtering, use\n * `pipe.filter()`. More.\n */')).toHaveLength(1);
	expect(filterAdvice('`pipe.filter()` filters the first load only. Events go to every subscriber.')).toEqual([]);
});

it('does not name pipe.filter as a place for the predicates of live.access', () => {
	const types = readFileSync(root + 'src/server.d.ts', 'utf8').replaceAll(/\s*\n\s*\* ?/g, ' ');
	const composes = types.split(/(?<=[.)])\s/).filter((sentence) => /composes with/.test(sentence));
	expect(composes.join(' ')).toContain('live.stream({ access })');
	expect(composes.join(' ')).not.toContain('pipe.filter');
});

it('never offers pipe.filter for events', () => {
	const files = ['README.md', 'MIGRATION.md', ...['src', 'docs'].flatMap((folder) =>
		readdirSync(root + folder, { recursive: true }).map((file) => folder + '/' + file.replaceAll('\\', '/')))]
		.filter((file) => /\.(?:md|js|ts)$/.test(file));
	expect(files.length).toBeGreaterThan(100);
	expect(files.flatMap((file) => filterAdvice(readFileSync(root + file, 'utf8')).map((sentence) => file + ': ' + sentence))).toEqual([]);
});
