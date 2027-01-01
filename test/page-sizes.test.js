import { describe, expect, it } from 'vitest';
import { PAGES, judge } from '../scripts/check-page-sizes.js';

const none = { since: '1.0.0', pages: {} };
const grown = { since: '1.0.0', pages: { 'edits rows': { bytes: 400, why: 'Edits survive a reload.' } } };

describe('the size of a page against the published version', () => {
	it('accepts a smaller page and what compression moves', () => {
		expect(judge({ 'shows rows': 20_000, 'edits rows': 25_000 }, { 'shows rows': 20_200, 'edits rows': 20_000 }, '1.0.0', none)).toEqual([]);
	});

	it('names a page that grew and where its reason goes', () => {
		const [problem, ...others] = judge({ 'shows rows': 20_000, 'edits rows': 25_000 }, { 'shows rows': 20_201, 'edits rows': 25_000 }, '1.0.0', none);
		expect(others).toEqual([]);
		expect(problem).toBe('A page that shows rows grew by 201 bytes since 1.0.0, from 20000 to 20201. Make it smaller, or record the reason in scripts/page-growth.json under "since": "1.0.0".');
	});

	it('takes a reason up to its bytes, for its page and for its release', () => {
		const published = { 'shows rows': 20_000, 'edits rows': 25_000 };
		expect(judge(published, { ...published, 'edits rows': 25_400 }, '1.0.0', grown)).toEqual([]);
		expect(judge(published, { ...published, 'edits rows': 25_401 }, '1.0.0', grown)).toEqual([expect.stringContaining('scripts/page-growth.json allows 400.')]);
		expect(judge(published, { ...published, 'shows rows': 20_400 }, '1.0.0', grown)).toHaveLength(1);
		expect(judge(published, { ...published, 'edits rows': 25_400 }, '1.0.1', grown)).toHaveLength(1);
		expect(judge(published, { ...published, 'edits rows': 25_400 }, '1.0.0', { since: '1.0.0', pages: { 'edits rows': { bytes: 400, why: '' } } })).toHaveLength(1);
	});

	it('covers the kinds of pages that the docs list', () => {
		expect(Object.keys(PAGES)).toEqual(expect.arrayContaining(['calls a function', 'shows rows', 'edits rows', 'shows a room', 'shows a smooth view']));
	});
});
