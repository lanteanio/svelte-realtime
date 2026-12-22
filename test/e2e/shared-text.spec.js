import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';

// The text field example of docs/shared-documents.md on two pages with real keys.

/** Two people on one note, and a third who opens it at the end. */
async function openNote(browser, id = randomUUID()) {
	const contexts = [];
	const open = async () => {
		contexts.push(await browser.newContext());
		const page = await contexts.at(-1).newPage();
		await page.goto('/note?id=' + id);
		const field = page.locator('textarea');
		await expect(field).toBeVisible();
		return { page, field };
	};
	const [ann, ben] = [await open(), await open()];
	return {
		ann, ben, open,
		async shows(text) {
			await expect(ann.field).toHaveValue(text);
			await expect(ben.field).toHaveValue(text);
		},
		close: () => Promise.all(contexts.map((context) => context.close()))
	};
}

/** Type until the other page has it, so that both are connected. */
async function write(note, text) {
	await expect(note.ann.field).toBeEnabled();
	await note.ann.field.pressSequentially(text);
	await note.shows(text);
}

const select = (field, start, end = start) => field.evaluate((node, range) => {
	node.focus();
	node.setSelectionRange(...range);
}, [start, end]);
const selection = (field) => field.evaluate((node) => [node.selectionStart, node.selectionEnd]);

test('keeps the words of two people who type at once', async ({ browser }) => {
	const note = await openNote(browser);
	try {
		await write(note, 'one two');
		await select(note.ann.field, 3);
		await select(note.ben.field, 7);
		await Promise.all([
			note.ann.page.keyboard.type(' first person types this', { delay: 15 }),
			note.ben.page.keyboard.type(' second person types that', { delay: 15 })
		]);
		await note.shows('one first person types this two second person types that');
		const late = await note.open();
		await expect(late.field).toHaveValue('one first person types this two second person types that');
	} finally {
		await note.close();
	}
});

test('deletes and replaces one of two neighbouring emoji', async ({ browser }) => {
	const note = await openNote(browser);
	const [grin, beam, rocket] = ['\u{1f600}', '\u{1f601}', '\u{1f680}'];
	try {
		await write(note, grin + beam);
		await select(note.ben.field, 2);
		await note.ben.page.keyboard.press('Backspace');
		await note.shows(beam);
		await note.ben.page.keyboard.insertText(grin);
		await note.shows(grin + beam);
		await select(note.ann.field, 2, 4);
		await note.ann.page.keyboard.insertText(rocket);
		await note.shows(grin + rocket);
		await select(note.ann.field, 0, 2);
		await note.ann.page.keyboard.insertText(beam);
		await note.shows(beam + rocket);
		await expect((await note.open()).field).toHaveValue(beam + rocket);
	} finally {
		await note.close();
	}
});

test('keeps caret and selection when others type in front of them', async ({ browser }) => {
	const note = await openNote(browser);
	try {
		await write(note, 'red green blue');
		await select(note.ben.field, 4, 9);
		await select(note.ann.field, 0);
		await note.ann.page.keyboard.type('old ');
		await note.shows('old red green blue');
		expect(await selection(note.ben.field)).toEqual([8, 13]);
		await note.ben.page.keyboard.type('gold');
		await note.shows('old red gold blue');
		expect(await selection(note.ann.field)).toEqual([4, 4]);
		await note.ann.page.keyboard.type('dark ');
		await note.shows('old dark red gold blue');
		await note.ben.page.keyboard.type('en');
		await note.shows('old dark red golden blue');
	} finally {
		await note.close();
	}
});

test('puts composed text where it was typed while others type', async ({ browser, browserName }) => {
	test.skip(browserName !== 'chromium', 'Only Chromium can compose text from a test.');
	const note = await openNote(browser);
	try {
		await write(note, 'start end');
		await select(note.ben.field, 5);
		const input = await note.ben.page.context().newCDPSession(note.ben.page);
		await input.send('Input.imeSetComposition', { text: 'n', selectionStart: 1, selectionEnd: 1 });
		await input.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
		await select(note.ann.field, 0);
		await note.ann.page.keyboard.type('new ');
		await select(note.ann.field, 13);
		await note.ann.page.keyboard.type('!');
		await expect(note.ann.field).toHaveValue('new start end!');
		await expect(note.ben.field).toHaveValue('startni end');
		await input.send('Input.insertText', { text: '\u4f60' });
		await note.shows('new start\u4f60 end!');
		expect(await selection(note.ben.field)).toEqual([10, 10]);
		await note.ben.page.keyboard.type('?');
		await note.shows('new start\u4f60? end!');
	} finally {
		await note.close();
	}
});

test('disables the field of a reader', async ({ browser }) => {
	const note = await openNote(browser, 'locked-' + randomUUID());
	try {
		await expect(note.ann.field).toBeDisabled();
	} finally {
		await note.close();
	}
});
