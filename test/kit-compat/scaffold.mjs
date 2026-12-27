import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, dirname, resolve, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { resolveNpmCli } from '../../scripts/npm-cli.js';
import { sawCounterRestart } from './counter.mjs';
import { installedCut } from '../../scripts/realtime-siblings.js';
import { inventoryMarkdown } from '../../scripts/check-doc-code.js';
import { counterFiles } from './counter-files.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const option = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const npm = resolveNpmCli();
const directory = resolve(root, 'test-results', 'scaffold-' + Date.now());
mkdirSync(directory, { recursive: true });
const adapterPack = option('--adapter-pack') ?? installedCut(root)?.tarball;
const realtimePack = option('--realtime-pack') ?? join(directory, JSON.parse(execFileSync(process.execPath,
	[npm, 'pack', '--json', '--ignore-scripts', '--pack-destination', directory],
	{ cwd: root, encoding: 'utf8', windowsHide: true }))[0].filename);
const demoRedisUrl = option('--demo-redis-url');
const template = option('--template');
const templates = template ? [template] : demoRedisUrl ? ['example', 'minimal', 'demo'] : ['example', 'minimal'];
assert(!template || ['example', 'minimal', 'demo'].includes(template), 'Unknown template');
assert(!(template === 'demo' || process.argv.includes('--demo-redis-url')) || demoRedisUrl, 'Pass a Redis URL with --demo-redis-url');
if (demoRedisUrl !== undefined) {
	const url = new URL(demoRedisUrl);
	assert(url.protocol === 'redis:' && ['127.0.0.1', '[::1]'].includes(url.hostname) && url.port,
		'Use a disposable Redis instance on an explicit loopback port');
}
const packages = new Map();
for (const path of [adapterPack, realtimePack].filter(Boolean)) {
	const bytes = readFileSync(resolve(path));
	const archive = resolve(path);
	const manifest = JSON.parse(execFileSync('tar', ['-xOf', basename(archive), 'package/package.json'], { cwd: dirname(archive), encoding: 'utf8', windowsHide: true }));
	packages.set(manifest.name, { manifest, bytes, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'), shasum: createHash('sha1').update(bytes).digest('hex') });
}
assert(packages.has('svelte-realtime'), 'Pass a svelte-realtime archive');
if (adapterPack) assert(packages.has('svelte-adapter-uws'), 'Pass a svelte-adapter-uws archive');
console.log('Scaffold: svelte-adapter-uws from ' + (adapterPack ? resolve(adapterPack) : 'npm'));
const readPacked = file => execFileSync('tar', ['-xOf', basename(realtimePack), 'package/' + file], {
	cwd: dirname(resolve(realtimePack)), encoding: 'utf8', windowsHide: true
});
const snippets = inventoryMarkdown(readPacked('README.md'));
const counter = templates.includes('minimal') ? counterFiles(readPacked('docs/manual-setup.md')) : [];
const quick = snippets.find(block => block.section === 'Quick start' && block.language === 'bash').content.trim().split(/\r?\n/);
// Dispatch only the documented programs. Pass each argument through
// directly, without running Markdown as a shell script.
const [[launcher, cli, example, ...options], [cd, cwd], [manager, ...devCommand]] = quick.map(line => line.split(/\s+/));
assert(launcher === 'npx' && cd === 'cd' && manager === 'npm', 'Unsupported Quick start program');
const cliName = cli.split('@')[0];
assert(cliName === packages.get('svelte-realtime').manifest.name, 'Quick start invokes the wrong package');
assert(/^[a-zA-Z0-9_-]+$/.test(example) && cwd === example, 'Invalid Quick start project directory');
writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'scaffold-smoke', private: true }));
const npmrc = join(directory, 'npmrc');
writeFileSync(npmrc, '');
const results = [];
const report = { passed: false, directory, results };
if (!template && !demoRedisUrl) results.push({ name: 'demo', skipped: true, reason: 'Provide --demo-redis-url' });
let registryUrl;
const registry = createServer((req, res) => {
	const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).slice(1);
	const packageEntry = packages.get(path);
	if (packageEntry) {
		const { manifest, integrity, shasum } = packageEntry;
		res.setHeader('content-type', 'application/json');
		res.end(JSON.stringify({ name: manifest.name, 'dist-tags': { latest: manifest.version }, versions: { [manifest.version]: { ...manifest, dist: { tarball: registryUrl + '/' + manifest.name + '/-/' + manifest.name + '-' + manifest.version + '.tgz', integrity, shasum } } } }));
		return;
	}
	for (const { manifest, bytes } of packages.values()) {
		if (path === manifest.name + '/-/' + manifest.name + '-' + manifest.version + '.tgz') {
			res.setHeader('content-type', 'application/octet-stream');
			res.end(bytes);
			return;
		}
	}
	if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
	res.writeHead(307, { location: 'https://registry.npmjs.org/' + path + new URL(req.url, 'http://localhost').search });
	res.end();
});
await new Promise(resolve => registry.listen(0, '127.0.0.1', resolve));
registryUrl = 'http://127.0.0.1:' + registry.address().port;
const env = { ...process.env, npm_config_registry: registryUrl, npm_config_userconfig: npmrc, npm_config_audit: 'false', npm_config_fund: 'false' };
delete env.NODE_AUTH_TOKEN;
delete env.NPM_TOKEN;
delete env.NODE_ENV;
for (const key of Object.keys(env)) {
	if (/^npm_config_(force|legacy_peer_deps|strict_peer_deps|package|call|cache)$/i.test(key)) delete env[key];
}
Object.assign(env, { npm_config_cache: join(directory, 'npm-cache'), npm_config_force: 'false', npm_config_legacy_peer_deps: 'false', npm_config_strict_peer_deps: 'true' });
function start(args, cwd, extraEnv = {}) {
	const child = spawn(process.execPath, args, {
		cwd, env: { ...env, ...extraEnv }, detached: process.platform !== 'win32',
		windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
	});
	let output = '';
	child.stdout.on('data', data => { output += data; });
	child.stderr.on('data', data => { output += data; });
	child.output = () => output;
	child.completion = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code)); });
	return child;
}
async function stop(child) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform === 'win32') {
		const kill = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
		await new Promise(resolve => kill.once('exit', resolve));
	} else {
		try { process.kill(-child.pid, 'SIGTERM'); }
		catch (error) { if (error.code !== 'ESRCH') throw error; }
	}
	await child.completion;
}
async function command(name, args, cwd, extraEnv) {
	console.log('Running ' + name);
	const child = start(args, cwd, extraEnv);
	const timer = setTimeout(() => { void stop(child); }, 360000);
	try {
		const code = await child.completion;
		writeFileSync(join(directory, name + '.log'), child.output());
		assert.equal(code, 0, name + ' failed:\n' + child.output());
		assert(!/transformIndexHtml.*not supported|transform_index_html_unsupported/.test(child.output()), 'Unsupported Vite hook warning');
		results.push({ name, passed: true });
	} finally { clearTimeout(timer); await stop(child); }
}
async function freePort() {
	const server = createServer();
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	await new Promise(resolve => server.close(resolve));
	return port;
}
function listening(port) {
	return new Promise(resolve => {
		const socket = createConnection({ port, host: '127.0.0.1' });
		socket.once('connect', () => { socket.destroy(); resolve(true); });
		socket.once('error', () => resolve(false));
	});
}
async function waitFor(fn, timeout = 30000) {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		const value = await fn();
		if (value) return value;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	throw new Error('Timed out waiting for ' + fn.name);
}
function unpack(payload) {
	try {
		const message = JSON.parse(payload);
		return message?.type === 'batch' && Array.isArray(message.events) ? message.events : message?.batch ?? [message];
	} catch { return []; }
}
async function counterSmoke(pages, demo, frames) {
	if (demo) {
		for (const page of pages) await page.locator('[data-testid="counter"][data-hydrated="true"]').waitFor();
		const zeros = await Promise.all(pages.map(page =>
			page.locator('[data-testid="ledger-row"][data-value="0"]').elementHandles()));
		const before = frames.length;
		// Older templates use window.confirm. The current demo opens a dialog in the page.
		let native = false;
		const confirm = dialog => { native = true; return dialog.accept(); };
		pages[0].once('dialog', confirm);
		await pages[0].getByTestId('reset-button').click();
		pages[0].off('dialog', confirm);
		if (!native) {
			const dialog = pages[0].getByRole('dialog');
			await dialog.getByTestId('reset-confirm').click();
			await dialog.waitFor({ state: 'hidden' });
		}
		const reset = await waitFor(function resetRequest() {
			return frames.slice(before)
				.filter(frame => frame.page === 0 && frame.direction === 'sent')
				.flatMap(frame => unpack(frame.payload))
				.find(message => message?.rpc === 'demos/counter-resume/reset');
		});
		const reply = await waitFor(function resetConfirmation() {
			return frames.slice(before)
				.filter(frame => frame.page === 0 && frame.direction === 'received')
				.flatMap(frame => unpack(frame.payload))
				.find(message => message?.topic === '__rpc' && String(message.event) === String(reset.id));
		});
		assert.equal(reply.data?.ok, true, 'Counter reset failed');
		for (const [index, page] of pages.entries()) {
			await waitFor(function counterTicks() {
				const ticks = frames.slice(before)
					.filter(frame => frame.page === index && frame.direction === 'received')
					.flatMap(frame => unpack(frame.payload))
					.filter(message => message?.topic === 'demos:counter:tick' && message.event === 'set')
					.map(message => message.data);
				return sawCounterRestart(reply.data.data, ticks);
			});
			if (reply.data.data.generation === undefined) {
				// The older demo clears the sender's history, including zero.
				await page.locator('[data-testid="ledger-row"][data-value="1"]').first().waitFor();
			} else {
				// The second tab keeps its history. Its previous one cannot
				// prove that the first tick of this reset reached the page.
				await page.waitForFunction(previous => {
					const zero = document.querySelector('[data-testid="ledger-row"][data-value="0"]');
					return zero && !previous.includes(zero) && zero.previousElementSibling?.dataset.value === '1';
				}, zeros[index]);
			}
		}
		return;
	}
	for (const page of pages) await page.getByText('Count: 0', { exact: true }).waitFor();
	await pages[0].getByRole('button', { name: 'Increase count by one', exact: true }).click();
	for (const page of pages) await page.getByText('Count: 1', { exact: true }).waitFor();
	await pages[1].getByRole('button', { name: 'Increase count by one', exact: true }).click();
	for (const page of pages) await page.getByText('Count: 2', { exact: true }).waitFor();
	assert(frames.some(frame => frame.direction === 'sent' && unpack(frame.payload).some(message => message.rpc === 'counter/increment')), 'No real counter RPC WebSocket frame');
}
async function browserSmoke(template, app, mode, appEnv) {
	const demo = template === 'demo';
	const dev = mode !== 'production';
	const name = template + '-' + mode;
	console.log('Running ' + name);
	const port = await freePort();
	const url = 'http://127.0.0.1:' + port;
	const pageUrl = new URL(demo ? '/demos/counter-resume' : '/', url).href;
	// SvelteKit names the preview script after a build, so it must serve WebSockets.
	const args = dev ? [npm, ...devCommand, '--', '--host', '127.0.0.1', '--port', String(port), '--strictPort'] : [npm, 'run', 'preview'];
	const child = start(args, app, {
		...appEnv, PORT: String(port), HOST: '127.0.0.1', ORIGIN: url,
		NODE_ENV: dev ? 'development' : 'production'
	});
	let browser;
	const errors = [];
	try {
		await waitFor(function serverReady() {
			assert.equal(child.exitCode, null, child.output());
			// A browser owns the first HTTP request, including its cold imports.
			return listening(port);
		}, 60000);
		browser = await chromium.launch({ headless: true });
		const context = await browser.newContext();
		const pages = [await context.newPage(), await context.newPage()];
		await pages[0].coverage.startJSCoverage({ resetOnNavigation: false });
		const frames = [];
		const loads = pages.map(() => 0);
		for (const [index, page] of pages.entries()) {
			page.on('load', () => { loads[index]++; });
			page.on('pageerror', error => errors.push(error.toString()));
			page.on('console', message => {
				if (message.type() === 'error') errors.push(message.text());
			});
			page.on('websocket', socket => {
				if (new URL(socket.url()).pathname !== '/ws') return;
				socket.on('framesent', event => frames.push({ page: index, direction: 'sent', payload: String(event.payload) }));
				socket.on('framereceived', event => frames.push({ page: index, direction: 'received', payload: String(event.payload) }));
			});
			assert((await page.goto(pageUrl, { timeout: 90000 }))?.ok(), 'Scaffold page did not return HTTP success');
		}
		await counterSmoke(pages, demo, frames);
		const scripts = await pages[0].coverage.stopJSCoverage();
		const coverage = join(root, 'coverage/scaffold');
		mkdirSync(coverage, { recursive: true });
		const result = scripts.filter(script => script.url.startsWith(url + '/'))
			.map(({ url, functions, scriptId }) => ({ url: new URL(url).pathname, functions, scriptId }));
		writeFileSync(join(coverage, name + '.json'), JSON.stringify({ result }) + '\n');
		const functions = result.flatMap(script => script.functions);
		const called = functions.filter(fn => fn.ranges[0]?.count > 0).length;
		console.log(name + ' browser coverage: ' + called + '/' + functions.length + ' functions called');
		assert(frames.some(frame => frame.direction === 'received'), 'No real WebSocket delivery');
		if (dev) {
			await pages[0].waitForFunction(() => Boolean(window.__svelte_realtime_devtools));
			await pages[0].locator('#svelte-realtime-devtools').waitFor({ state: 'attached' });
			await pages[0].keyboard.press('Control+Shift+L');
			await pages[0].locator('#svelte-realtime-devtools').waitFor({ state: 'visible' });
			// Wait briefly after opening devtools so any late Vite dependency optimization
			// or unexpected page reload surfaces in dev (both cold and warm runs).
			await pages[0].waitForTimeout(3000);
			const failures = [];
			const late = child.output().match(/(?:new )?dependenc(?:y|ies) optimized:[^\n]*/g);
			if (late) failures.push('dependencies optimized after startup: ' + late.join('; '));
			if (/optimized dependencies changed/.test(child.output())) failures.push('dependency optimization reloaded the pages');
			if (loads.some(count => count !== 1)) failures.push('page loads ' + JSON.stringify(loads));
			assert.deepEqual(failures, [], name + ': ' + failures.join(', '));
		}
		assert.deepEqual(errors, [], 'Browser errors');
		assert(!/no such live function registered/i.test(child.output()) &&
			!frames.some(frame => frame.direction === 'received' && /no such live function registered/i.test(frame.payload)),
		'Counter handler was missing from the live registry');
		const rpcErrors = frames
			.filter(frame => frame.direction === 'received')
			.flatMap(frame => unpack(frame.payload))
			.filter(message => message?.topic === '__rpc' && message.data && (message.data.ok === false || message.data.error !== undefined));
		assert.deepEqual(rpcErrors, [], 'Unexpected RPC error frames');
		assert(!/\bRpcError\b/.test(child.output()), 'Unexpected RpcError in server output');
		assert(!/transformIndexHtml.*not supported|transform_index_html_unsupported/.test(child.output()), 'Unsupported Vite hook warning');
		results.push({ name: name + ' counter RPC and live stores', passed: true, frames: frames.length });
	} catch (error) {
		if (errors.length > 0) throw new Error(name + ' browser errors\n' + errors.join('\n'), { cause: error });
		throw error;
	} finally {
		if (browser) await browser.close();
		await stop(child);
		writeFileSync(join(directory, name + '.log'), child.output());
	}
}
function verifyPackageGraph(app, template) {
	const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
	assert(!manifest.dependencies?.['@sveltejs/adapter-auto'] && !manifest.devDependencies?.['@sveltejs/adapter-auto'], 'Scaffold kept adapter-auto in its manifest');
	const graph = JSON.parse(execFileSync(process.execPath, [npm, 'ls', '--all', '--json'], { cwd: app, env, encoding: 'utf8', windowsHide: true }));
	function assertNoAuto(node) {
		assert(!node.dependencies?.['@sveltejs/adapter-auto'], 'Scaffold installed adapter-auto');
		for (const dependency of Object.values(node.dependencies || {})) assertNoAuto(dependency);
	}
	assertNoAuto(graph);
	results.push({ name: template + ' installed graph excludes adapter-auto', passed: true });
}
function clearCache(app) {
	const cache = join(app, 'node_modules', '.vite');
	if (existsSync(cache)) {
		assert(realpathSync(cache).startsWith(realpathSync(app) + sep), 'Vite cache is outside the scaffold project');
		rmSync(cache, { force: true, recursive: true });
	}
	return cache;
}
try {
	// Substitute the candidate archive for the published package spec. The
	// documented project and CLI arguments run against the package under test.
	const invoke = [npm, 'exec', '--yes', '--package=' + resolve(realtimePack), '--', cliName];
	for (const template of templates) {
		const demo = template === 'demo';
		const name = template === 'example' ? example : template;
		const app = join(directory, name);
		const appEnv = demo ? {
			DATABASE_URL: '',
			REDIS_URL: demoRedisUrl,
			DEMO_NEWS_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
			DEMO_PRIVACY_SECRET: randomBytes(32).toString('hex')
		} : {};
		await command(template + '-scaffold', [...invoke, name, ...(template === 'example' ? options : ['--template', template])], directory, appEnv);
		verifyPackageGraph(app, template);
		if (template === 'minimal') {
			// Exercise the minimal wiring with the first counter module a reader
			// adds. Minimal itself deliberately ships without an example.
			assert(!existsSync(join(app, 'src/live/counter.js')) && !existsSync(join(app, 'src/live/counter.ts')));
			mkdirSync(join(app, 'src/live'), { recursive: true });
			for (const [file, content] of counter) writeFileSync(join(app, file), content);
		}
		const cache = clearCache(app);
		assert(!existsSync(cache), 'Cold dev starts without a Vite dependency cache');
		await browserSmoke(template, app, 'dev-cold', appEnv);
		assert(existsSync(join(cache, 'deps/_metadata.json')), 'Cold dev did not create an optimized dependency cache');
		await browserSmoke(template, app, 'dev-warm', appEnv);
		await command(template + '-build', [npm, 'run', 'build'], app, appEnv);
		await browserSmoke(template, app, 'production', appEnv);
	}
	report.passed = results.some(result => result.skipped) ? null : true;
	console.log(JSON.stringify(report, null, 2));
} catch (error) {
	results.push({ name: 'failure', passed: false, error: error.stack });
	throw error;
} finally {
	writeFileSync(join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n');
	await new Promise(resolve => registry.close(resolve));
}
