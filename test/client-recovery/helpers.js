import { expect, test } from '@playwright/test';
import { installNativeFaults } from './faults.browser.js';

export async function openActor(browser, name, room, route = 'gaps', parameters = {}) {
	const baseURL = process.env.REALTIME_GAP_BASE_URL;
	if (!baseURL) throw new Error('Production gap fixture did not publish its address');
	const context = await browser.newContext();
	const diagnostics = { console: [], pageErrors: [] };
	let page;
	try {
		await context.addCookies([{ name: 'actor', value: name, url: baseURL }]);
		await context.addInitScript(installNativeFaults);
		page = await context.newPage();
		if (route === 'doc' || parameters.clock) await page.clock.install();
		page.on('console', message => { if (['error', 'warning'].includes(message.type())) diagnostics.console.push(message.text()); });
		page.on('pageerror', error => { diagnostics.pageErrors.push(error.stack || error.message); });
		const query = new URLSearchParams({ room, ...parameters });
		await page.goto(baseURL + '/' + route + '?' + query);
		await expect(page.getByTestId('ready')).toHaveText('ready');
		return { context, page, diagnostics, name };
	} catch (error) {
		if (page) await capture({ page, diagnostics, name }, 'startup');
		await context.close(); throw error;
	}
}

async function capture(actor, phase) {
	let browser;
	try {
		browser = await actor.page.evaluate(() => {
			let state, debug;
			try { state = window.__gapTest?.read(); debug = window.__gapTest?.debug?.(); } catch (error) { state = String(error); }
			return { url: location.href, state, debug, sent: window.__gapWire?.sent().slice(-40),
				received: window.__gapWire?.received().slice(-40), binaryHeaders: window.__gapWire?.binaryHeaders().slice(-40),
				observations: window.__gapWire?.observations().slice(-10), body: document.body.innerText.slice(0, 4000) };
		});
	} catch (error) { browser = { unavailable: String(error) }; }
	await test.info().attach('native-' + phase + '-' + actor.name + '.json', {
		body: JSON.stringify({ diagnostics: actor.diagnostics, browser }), contentType: 'application/json'
	});
}

export async function releaseActors(actors) {
	if (test.info().status !== test.info().expectedStatus) {
		for (const actor of actors) await capture(actor, 'failure');
	}
	await Promise.allSettled(actors.map(actor => actor.page.evaluate(() => window.__gapWire.release())));
	await Promise.all(actors.map(actor => actor.context.close()));
}

export async function reconnect(page, rpc) {
	return page.evaluate(async rpc => {
		const after = rpc ? window.__gapWire.sent().filter(frame => frame.rpc === rpc && typeof frame.id === 'string').length : 0;
		const completion = rpc ? window.__gapWire.waitForRpc(rpc, after) : null;
		window.__gapTest.pause(); window.__gapTest.resume();
		return completion ? await completion : null;
	}, rpc);
}
