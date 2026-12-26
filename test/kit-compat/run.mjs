import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { brotliCompressSync } from 'node:zlib';
import { once } from 'node:events';
import { readFile, readdir, writeFile, mkdir, rename, unlink, rm, realpath, cp, mkdtemp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { waitForFixture } from './server-ready.mjs';
import { matchKnown, RELOAD, SPLIT } from './known-failures.mjs';
import { parseViteMajor } from './matrix.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
function option(name, fallback) {
	const index = args.indexOf(name);
	return index < 0 ? fallback : args[index + 1];
}
const kit = option('--kit', '3');
const mode = option('--mode', 'dev');
assert.ok(['2', '3'].includes(kit), '--kit must be 2 or 3');
assert.ok(['dev', 'production'].includes(mode), '--mode must be dev or production');
const hmr = args.includes('--hmr');
assert.ok(!hmr || mode === 'dev', '--hmr requires --mode dev');
const devtools = !args.includes('--no-devtools');
const adapterMode = option('--adapter', 'default');
assert.ok(['default', 'wrapped', 'none'].includes(adapterMode), 'Unknown adapter mode');
assert.ok(adapterMode === 'default' || kit === '3', 'Adapter variants require Kit 3');
const viteMajor = option('--vite', 'locked');
assert.ok(['locked', '5'].includes(viteMajor), '--vite must be 5');
assert.ok(viteMajor === 'locked' || kit === '2', '--vite 5 requires Kit 2');
// Checks the matrix expects to fail on the installed adapter, passed as JSON
// in --known-adapter-failures: [{ checks, signature, restart }]. A failure is
// known only when its check is listed (or checks is null for any check) and
// its error matches the signature. "restart" starts a fresh server after the
// failure, because the adapter left this one in a state later checks cannot
// use. Every check still runs.
const knownFailures = JSON.parse(option('--known-adapter-failures', '[]'));
for (const entry of knownFailures) {
	assert.ok(entry.checks === null || (Array.isArray(entry.checks) && entry.checks.length), 'A known adapter failure names its checks or null');
	assert.ok(typeof entry.signature === 'string' && entry.signature, 'A known adapter failure needs an error signature');
}
const probeSsr = args.includes('--ssr-optimize');
assert.ok(!probeSsr || (kit === '2' && viteMajor !== '5' && mode === 'dev' && !hmr), '--ssr-optimize requires Kit 2 in dev mode on Vite 6 or newer without --hmr');
const driveCase = option('--drive-case', 'as-invoked');
assert.ok(['as-invoked', 'lower'].includes(driveCase), '--drive-case must be lower');
assert.ok(driveCase === 'as-invoked' || (process.platform === 'win32' && kit === '3'), '--drive-case requires Windows and Kit 3');
const fixture = path.resolve(option('--fixture', path.join(root, 'test', 'fixtures', 'kit' + kit + (viteMajor === '5' ? '-vite5' : ''))));
// The locked Vite realpaths the drive letter. Other versions can
// preserve the spelling that SvelteKit uses for its working directory.
const workdir = driveCase === 'lower' ? fixture.replace(/^[A-Za-z]:/, drive => drive.toLowerCase()) : fixture;
const requireFixture = createRequire(path.join(fixture, 'package.json'));
const installedVite = requireFixture('vite/package.json').version;
const installedViteMajor = parseViteMajor(installedVite);
assert.ok(!probeSsr || installedViteMajor >= 6, '--ssr-optimize requires Vite 6 or newer; fixture installs Vite ' + installedVite);
const { chromium, expect: baseExpect } = await import('@playwright/test');
const { WebSocket } = requireFixture('ws');
// npm scripts start Vite under the same spelling as the working directory.
const vite = path.join(workdir, 'node_modules', 'vite', 'bin', 'vite.js');
const reportPath = path.resolve(option('--report', path.join(root, 'test-results',
	'kit-compat-' + kit + (viteMajor === '5' ? '-vite5' : '') + '-' + mode + (devtools ? '' : '-no-devtools') + (probeSsr ? '-ssr-optimize' : '') + '.json')));
// The fixtures install this checkout as a packed copy (npm ci --install-links),
// so a run must refuse an installed copy whose source differs from the checkout.
async function sourceHash(directory) {
	const digest = createHash('sha256');
	const files = (await readdir(directory, { recursive: true, withFileTypes: true }))
		.filter(entry => entry.isFile())
		.map(entry => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
		.sort();
	for (const file of files) digest.update(file + '\0').update(await readFile(path.join(directory, file))).update('\0');
	return digest.digest('hex');
}
const sourceDigest = await sourceHash(path.join(root, 'src'));
assert.equal(await sourceHash(path.join(fixture, 'node_modules', 'svelte-realtime', 'src')), sourceDigest,
	'The fixture has a stale svelte-realtime copy. Run npm ci --install-links in ' + fixture);
const report = {
	ssrOptimize: probeSsr,
	kit, vite: installedVite, mode, devtools, hmr, adapterMode, driveCase,
	startedAt: new Date().toISOString(),
	sourceHash: sourceDigest,
	checks: []
};
const readinessToken = randomUUID();
const env = { ...process.env, KIT_COMPAT_SECRET: 'fixture-secret', KIT_COMPAT_SESSION: readinessToken, KIT_COMPAT_DEVTOOLS: String(devtools), KIT_COMPAT_ADAPTER: adapterMode, KIT_COMPAT_REPORT_ROOT: String(driveCase !== 'as-invoked') };
const ssrCache = path.join(fixture, 'node_modules', '.vite-ssr-' + readinessToken);
if (probeSsr) env.KIT_COMPAT_SSR_CACHE = ssrCache;
// The server masks a call to an unregistered path as FORBIDDEN by default.
const UNREGISTERED = 'FORBIDDEN';
// A shared-state failure carries SPLIT only when HTTP and WebSocket really
// run different instances of the fixture's state module; any other mismatch
// (a store that never renders, a stale value) is an ordinary failure.
// Ask for the WebSocket side's instance id on a socket of its own, so the
// check's own socket and its recorded close codes stay untouched.
async function probeInstance() {
	const probe = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { headers: { Origin: origin } });
	try {
		await once(probe, 'open', { signal: AbortSignal.timeout(10000) });
		const id = 'instance-' + (++requestId);
		const answer = new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('instance RPC timed out')), 10000);
			probe.on('message', bytes => {
				let frame;
				try { frame = JSON.parse(bytes.toString()); } catch { return; }
				if (frame.topic !== '__rpc' || frame.event !== id) return;
				clearTimeout(timer);
				resolve(frame.data?.data);
			});
		});
		probe.send(JSON.stringify({ rpc: 'counter/instance', id, args: [] }));
		return await answer;
	} finally { probe.terminate(); }
}
// The first HTTP read after invalidation can rebuild the server graph.
// Give it the cold startup budget without retrying a failed response.
function readHttpState({ cold = false } = {}) {
	return fetch(origin + '/state', { signal: AbortSignal.timeout(cold ? 60000 : 15000) });
}
async function sharedStateFailure(message, cause) {
	let split = false;
	let detail;
	try {
		const response = await readHttpState();
		const http = (await response.json()).instance;
		const ws = await probeInstance();
		split = typeof http === 'string' && typeof ws === 'string' && http !== ws;
		detail = 'HTTP instance ' + http + ', WebSocket instance ' + ws;
	} catch (error) { detail = 'instance check failed: ' + error.message; }
	return new Error((split ? SPLIT + ': ' : '') + message + ' (' + detail + ')', { cause });
}
async function sameState(actual, expected, what) {
	try { assert.deepEqual(actual, expected); }
	catch (error) { throw await sharedStateFailure(what + ': got ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected), error); }
}
// A page store must show the count HTTP reads.
async function showsHttpCount(page, count) {
	try { await expect(page.getByTestId('counter')).toHaveText(String(count)); }
	catch (error) { throw await sharedStateFailure('a page store differs from the HTTP count ' + count + '\n' + error.message, error); }
}
// A dev reload closes sockets with 1012; the client reconnects after its
// jittered backoff (3 s base), so stores need longer than the 5 s default.
const expect = baseExpect.configure({ timeout: 20000 });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
let output = '';
let child;
let browser;
let socket;
let originalSource;
let originalRoute;
const routeFile = path.join(fixture, 'src/routes/state/+server.js');
const addedFile = path.join(fixture, 'src/live/extra.js');
let ownsAddedFile = false;
const liveFile = path.join(fixture, 'src', 'live', 'counter.js');
const hooksFile = path.join(fixture, 'src', 'hooks.ws.js');
const hooksAnchor = "return { id: 'compatibility-test' };";
const stateFile = path.join(fixture, 'src', 'lib', 'server', 'state.js');
let originalState;
let originalHooks;

async function check(name, fn) {
	try {
		await fn();
		report.checks.push({ name, status: 'passed' });
		console.log('PASS ' + name);
	} catch (error) {
		const text = error.stack || String(error);
		const known = matchKnown(knownFailures, name, text);
		report.checks.push({ name, status: known < 0 ? 'failed' : 'known-adapter-failure', known: known < 0 ? undefined : known, error: text });
		if (known < 0) throw error;
		console.log('KNOWN ADAPTER FAILURE ' + name);
		if (knownFailures[known].restart) await restartServer(name);
	}
}

function start(argv, extraEnv = {}) {
	const proc = spawn(process.execPath, argv, {
		cwd: workdir, env: { ...env, ...extraEnv }, windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe']
	});
	proc.stdout.on('data', value => { output += value.toString(); });
	proc.stderr.on('data', value => { output += value.toString(); });
	proc.on('error', error => { output += '\n' + error.stack; });
	return proc;
}

async function availablePort() {
	const server = createServer();
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
	return port;
}

// Close codes of server-initiated closes, so a report shows how a dev reload
// ends existing connections (the client warns only on unexpected codes).
report.serverCloseCodes = [];
// A probe socket polls while the server may be reloading. A handshake the
// reload refuses never opened and is no server close; once open, a probe's
// close is judged like any other.
async function connectSocket(origin, { probe = false } = {}) {
	if (socket) socket.closedByRunner = true;
	socket?.terminate();
	const opened = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { headers: { Origin: origin } });
	opened.on('open', () => { opened.wasOpen = true; });
	opened.on('close', code => { if (!opened.closedByRunner && (!probe || opened.wasOpen)) report.serverCloseCodes.push(code); });
	socket = opened;
	await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
}

let requestId = 0;
function rpc(name, args = [], stream = false, timeoutMs = 10000) {
	const id = 'compat-' + (++requestId);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => finish(new Error('RPC timed out: ' + name)), timeoutMs);
		function finish(error, value) {
			clearTimeout(timer);
			socket.off('message', message);
			socket.off('error', fail);
			socket.off('close', closed);
			if (error) reject(error); else resolve(value);
		}
		function message(bytes) {
			let frame;
			try { frame = JSON.parse(bytes.toString()); } catch { return; }
			if (frame.topic === '__rpc' && frame.event === id) finish(null, frame.data);
		}
		const fail = error => finish(error);
		const closed = () => finish(new Error('WebSocket closed during RPC ' + name));
		socket.on('message', message);
		socket.on('error', fail);
		socket.on('close', closed);
		socket.send(JSON.stringify({ rpc: name.includes('/') ? name : 'counter/' + name, id, args, ...(stream ? { stream: true } : {}) }));
	});
}

// Upgrade data is fixed per connection, so each attempt opens a new one.
async function freshRpc(name, accepts, args = []) {
	const deadline = Date.now() + 20000;
	let result;
	let lastError;
	while (Date.now() < deadline) {
		try {
			// While an import is pending the adapter can answer HTTP 503.
			// Only completed upgrades can receive a WebSocket close frame.
			await connectSocket(origin, { probe: true });
			// Sockets opened while hooks are absent can remain silent even
			// after the next generation starts accepting new connections.
			result = name === 'connection' ? await rpc(name, args, false, 2500) : await rpc(name, args);
			if (accepts(result)) return result;
		} catch (error) { lastError = error; }
		await pause(200);
	}
	throw new Error(RELOAD + ': a new connection did not reach the expected state: ' + name + ' ' + (JSON.stringify(result) ?? lastError?.message));
}

let origin;
let launch;
let pages = [];
const navigatedAt = new Map();
async function stopChild() {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, 'exit');
	child.kill();
	const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
	try { await exited; } finally { clearTimeout(timer); }
}
// Start a fresh server on the same port after a known adapter failure left the
// running one unusable, and reload the pages onto it.
async function restartServer(after) {
	report.restarts ??= [];
	report.restarts.push(after);
	console.log('RESTART after ' + after);
	if (socket) socket.closedByRunner = true;
	socket?.terminate();
	await stopChild();
	child = start(...launch);
	await waitForFixture({ child, origin, token: readinessToken });
	await connectSocket(origin);
	// The Vite client reloads its page itself once the server is back, which
	// can abort a navigation started here. Navigate until one completes, then
	// wait until neither page has navigated for a moment.
	for (const page of pages) {
		for (let attempt = 0; ; attempt++) {
			try { await page.goto(origin); break; } catch (error) { if (attempt === 4) throw error; await pause(500); }
		}
	}
	const deadline = Date.now() + 15000;
	for (const page of pages) {
		while (Date.now() - (navigatedAt.get(page) ?? 0) < 1500) {
			assert.ok(Date.now() < deadline, 'A page kept reloading after the restart');
			await pause(100);
		}
		await page.waitForFunction(() => window.compat);
	}
}

async function buildStep(argv, extraEnv) {
	const build = start(argv, extraEnv);
	const deadline = setTimeout(() => build.kill(), 120000);
	let code;
	try { [code] = await once(build, 'exit'); } finally { clearTimeout(deadline); }
	assert.equal(code, 0, output);
}

async function buildBrowser(offline = '') {
	await buildStep([vite, 'build'], { KIT_COMPAT_OFFLINE: offline });
	const directory = path.join(fixture, '.svelte-kit', 'output', 'client');
	const chunks = (await readdir(directory, { recursive: true })).filter(file => /\.(?:mjs|js)$/.test(file));
	assert.ok(chunks.length > 0, 'No browser JavaScript found in the Kit build');
	let bytes = 0;
	let brotli = 0;
	const offlineChunks = [];
	for (const file of chunks) {
		const chunk = await readFile(path.join(directory, file));
		if (/\.beforeReplay\b|\bfunction _drainOfflineQueue\s*\(/.test(chunk.toString('utf8'))) offlineChunks.push(file);
		bytes += chunk.length;
		brotli += brotliCompressSync(chunk).length;
	}
	return { chunks: chunks.length, bytes, brotli, offlineChunks };
}

async function runFixture() {
	const port = await availablePort();
	origin = 'http://127.0.0.1:' + port;
	if (mode === 'production') {
		await check('production build', async () => {
			const buildDirectory = path.resolve(fixture, 'build');
			assert.equal(path.relative(fixture, buildDirectory), 'build');
			await rm(buildDirectory, { recursive: true, force: true });
			if (adapterMode !== 'default') {
				const cli = path.join(path.dirname(requireFixture.resolve('@sveltejs/kit/package.json')), 'svelte-kit.js');
				await buildStep([cli, 'sync']);
			}
			// Exercise configure() in all three modes. If the fixture ever stops
			// reaching replay code, the positive control must catch that too.
			let enabled;
			let disabled;
			if (kit === '3' && adapterMode === 'default' && driveCase === 'as-invoked' && !args.includes('--fixture')) {
				enabled = await buildBrowser('true');
				disabled = await buildBrowser('false');
				assert.ok(enabled.offlineChunks.length, 'Explicit offline support did not ship in the Kit 3 browser');
				assert.deepEqual(disabled.offlineChunks, [], 'Replay shipped despite offline: false');
				assert.ok(enabled.brotli > disabled.brotli, 'Explicit offline: false did not shrink the Kit 3 browser bundle');
			}
			report.browserBundle = await buildBrowser();
			if (disabled) {
				assert.equal(report.browserBundle.bytes, disabled.bytes, 'Automatic Kit 3 browser bundle size differed from offline: false');
				assert.equal(report.browserBundle.brotli, disabled.brotli, 'Automatic Kit 3 browser brotli size differed from offline: false');
			}
			if (adapterMode !== 'none') await readFile(path.join(fixture, 'build', 'index.js'));
		});
		await check('production browser bundle and offline replay', async () => {
			// The locked fixtures use Kit versions that expose their source
			// options. Custom peer-matrix fixtures can use older Kit versions
			// where retaining the queue is the conservative decision.
			if (!args.includes('--fixture')) assert.deepEqual(report.browserBundle.offlineChunks, [], 'Unused offline replay shipped in the browser');
		});
		// Without an adapter Kit emits the application but no server to run.
		if (adapterMode === 'none') return;
		launch = [['build/index.js'], { HOST: '127.0.0.1', PORT: String(port), ORIGIN: origin }];
	} else {
		launch = [[vite, '--force', '--host', '127.0.0.1', '--port', String(port), '--strictPort']];
	}
	child = start(...launch);
	await check('server startup', async () => {
		await waitForFixture({ child, origin, token: readinessToken });
		if (mode === 'dev') assert.doesNotMatch(output, /resolve\.alias[^\n]*customResolver[^\n]*deprecated/i);
	});
	if (driveCase !== 'as-invoked') {
		await check('Vite resolves the requested Windows root', () => {
			const reported = output.match(/\[kit-compat\] vite root (.+)/)?.[1]?.trim();
			assert.ok(reported, 'Vite did not report its root');
			const kitRoot = workdir.split(path.sep).join('/');
			assert.equal(reported.toLowerCase(), kitRoot.toLowerCase(), 'Vite resolved another directory: ' + reported + ' instead of ' + kitRoot);
			report.mixedDriveCase = reported !== kitRoot;
			if (!args.includes('--fixture')) assert.ok(report.mixedDriveCase, 'The locked fixture did not exercise mixed drive case');
			console.log('Windows drive spelling: ' + (report.mixedDriveCase ? 'mixed' : 'matching'));
		});
	}
	async function coldRpc() {
		await connectSocket(origin);
		const response = await rpc('echo', ['cold-start']);
		assert.equal(response.ok, true, JSON.stringify(response));
		assert.deepEqual(response.data, { value: 'cold-start', token: 'fixture-secret', label: 'initial' });
	}
	if (probeSsr) {
		async function renderSsrCounter(expectedCount) {
			const response = await fetch(origin + '/ssr-counter', { signal: AbortSignal.timeout(15000) });
			const html = await response.text();
			assert.equal(response.status, 200, html.slice(0, 1000));
			const match = /data-ssr-count="([^"]+)"/.exec(html);
			assert.ok(match, 'The server-rendered stream did not contain the fixture count marker: ' + html.slice(0, 1000));
			await sameState(Number(match[1]), expectedCount, 'The server-rendered stream count differs from the WebSocket count');
			const bareMatch = /data-ssr-bare-count="([^"]+)"/.exec(html);
			assert.ok(bareMatch, 'The server-rendered stream did not contain the bare-import count marker: ' + html.slice(0, 1000));
			await sameState(Number(bareMatch[1]), expectedCount, 'The bare svelte-realtime SSR import count differs from the WebSocket count');
		}
		await check('cold SSR page load before any WebSocket RPC', async () => {
			await renderSsrCounter(0);
			await coldRpc();
		});
		let ssrClockBefore;
		await check('Kit 2 renders stream.load across cold SSR dependency optimization', async () => {
			const metadataFile = path.join(ssrCache, 'deps_ssr', '_metadata.json');
			async function optimizerState(ready) {
				const deadline = Date.now() + 20000;
				let state;
				do {
					try { state = JSON.parse(await readFile(metadataFile, 'utf8')); }
					catch (error) { if (error.code !== 'ENOENT') throw error; }
					if (state && ready(state)) return state;
					await pause(50);
				} while (Date.now() < deadline);
				assert.fail('SSR optimizer did not reach the expected generation: ' + JSON.stringify(state));
			}
			const clockBefore = await rpc('clockState');
			assert.equal(clockBefore.ok, true, JSON.stringify(clockBefore));
			assert.equal(typeof clockBefore.data.instance, 'string');
			ssrClockBefore = clockBefore.data.instance;
			const first = await rpc('increment', [3]);
			assert.equal(first.ok, true, JSON.stringify(first));
			assert.equal(first.data, 3);
			await renderSsrCounter(3);
			const before = await optimizerState(state => state.optimized.picocolors);
			assert.ok(!before.optimized['picocolors/picocolors.js'], 'The late dependency was already optimized');
			const trigger = await fetch(origin + '/ssr-counter/optimize', { signal: AbortSignal.timeout(15000) });
			assert.equal(await trigger.text(), 'optimizer-ready');
			const after = await optimizerState(state => state.optimized['picocolors/picocolors.js']);
			assert.notEqual(after.browserHash, before.browserHash, 'The SSR dependency URLs did not change');
			report.ssrOptimization = {
				before: { browserHash: before.browserHash, fileHash: before.optimized.picocolors.fileHash },
				after: { browserHash: after.browserHash, fileHash: after.optimized.picocolors.fileHash }
			};
			assert.ok(before.optimized.picocolors.fileHash && after.optimized.picocolors.fileHash);
			assert.notEqual(after.optimized.picocolors.fileHash, before.optimized.picocolors.fileHash, 'The existing SSR entry was not rebuilt');
			const second = await freshRpc('increment', result => result.ok, [4]);
			assert.equal(typeof second.data, 'number', JSON.stringify(second));
			assert.ok(second.data >= 4, 'Expected post-optimization count >= 4, got ' + JSON.stringify(second));
			await renderSsrCounter(second.data);
		});
		await check('cron publishes from the current module after SSR optimization', async () => {
			await connectSocket(origin);
			const start = await rpc('clock', [], true);
			assert.equal(start.ok, true, JSON.stringify(start));
			assert.equal(typeof start.data.instance, 'string');
			assert.notEqual(start.data.instance, ssrClockBefore, 'SSR optimization did not evaluate a new live module instance');
			report.ssrClockInstances = { before: ssrClockBefore, after: start.data.instance };
			const deadline = AbortSignal.timeout(10000);
			let frame;
			do {
				const [bytes] = await once(socket, 'message', { signal: deadline });
				frame = JSON.parse(bytes.toString());
			} while (frame.topic !== 'compat:clock' || frame.event !== 'set' || frame.data.ticks <= start.data.ticks);
			const current = await rpc('clockState');
			assert.equal(current.ok, true);
			assert.equal(frame.data.instance, start.data.instance);
			assert.equal(current.data.instance, frame.data.instance, 'The scheduled publication and the live RPC used different modules');
			assert.ok(current.data.ticks >= frame.data.ticks);
		});
		await check('Vite 6+ optimizes bare svelte-realtime for client and SSR-optimized dependencies from an installed copy', async () => {
			const { resolveConfig, optimizeDeps, createServer: createViteServer } = requireFixture('vite');
			const { default: realtimePlugin } = await import(pathToFileURL(requireFixture.resolve('svelte-realtime/vite')).href);
			const tempRoot = await mkdtemp(path.join(tmpdir(), 'kit-compat-bare-opt-'));
			const linkedPeers = [];
			try {
				await mkdir(path.join(tempRoot, 'src', 'live'), { recursive: true });
				await writeFile(path.join(tempRoot, 'package.json'), JSON.stringify({ name: 'kit-compat-bare-opt', type: 'module' }));
				await writeFile(path.join(tempRoot, 'src', 'live', 'counter.js'), "// realtime-allow-public\nimport { live } from 'svelte-realtime';\nexport const read = live.public(() => 'from-bare-live');\n");
				await writeFile(path.join(tempRoot, 'src', 'hooks.ws.js'), "import { realtime } from 'svelte-realtime/server';\nexport const { init, open, message, close, unsubscribe, shutdown } = realtime();\nexport { __register as register, __directCall as call } from 'svelte-realtime/server';\n");
				await writeFile(path.join(tempRoot, 'src', 'from-ssr-dep.js'), "export { register, call } from 'ssr-bare-consumer';\n");
				await writeFile(path.join(tempRoot, 'src', 'from-ssr-late.js'), "import late from 'ssr-late-dep';\nexport const marker = late.marker;\n");
				const installedRealtime = path.join(tempRoot, 'node_modules', 'svelte-realtime');
				await cp(path.join(fixture, 'node_modules', 'svelte-realtime'), installedRealtime, { recursive: true });
				for (const peer of ['svelte-adapter-uws', 'svelte', 'yjs', 'lib0']) {
					const srcPeer = path.join(fixture, 'node_modules', peer);
					const dstPeer = path.join(tempRoot, 'node_modules', peer);
					try { await symlink(srcPeer, dstPeer, 'junction'); linkedPeers.push(dstPeer); } catch {}
				}
				const clientDep = path.join(tempRoot, 'node_modules', 'client-consumer');
				await mkdir(clientDep, { recursive: true });
				await writeFile(path.join(clientDep, 'package.json'), JSON.stringify({ name: 'client-consumer', type: 'module', exports: './index.js' }));
				await writeFile(path.join(clientDep, 'index.js'), "export { live } from 'svelte-realtime';\n");
				const ssrDep = path.join(tempRoot, 'node_modules', 'ssr-bare-consumer');
				await mkdir(ssrDep, { recursive: true });
				await writeFile(path.join(ssrDep, 'package.json'), JSON.stringify({ name: 'ssr-bare-consumer', type: 'module', exports: './index.js' }));
				await writeFile(path.join(ssrDep, 'index.js'), "export { __register as register, __directCall as call } from 'svelte-realtime';\n");
				const ssrLateDep = path.join(tempRoot, 'node_modules', 'ssr-late-dep');
				await mkdir(ssrLateDep, { recursive: true });
				await writeFile(path.join(ssrLateDep, 'package.json'), JSON.stringify({ name: 'ssr-late-dep', main: './index.js' }));
				await writeFile(path.join(ssrLateDep, 'index.js'), "module.exports = { marker: 'late-ssr-dep' };\n");
				// 1. Client optimizer against an installed copy of svelte-realtime.
				const clientConfig = await resolveConfig({
					root: tempRoot, configFile: false, logLevel: 'silent',
					plugins: [realtimePlugin({ typedImports: false, devtools: false })],
					optimizeDeps: { noDiscovery: true, include: ['svelte-realtime', 'client-consumer'], exclude: ['svelte-realtime/client'] }
				}, 'serve');
				const optimized = await optimizeDeps(clientConfig, true, true);
				for (const name of ['svelte-realtime', 'client-consumer']) {
					assert.ok(optimized.optimized[name]?.file, 'Expected client optimizer output for ' + name);
					await readFile(optimized.optimized[name].file);
				}
				// 2. SSR-optimized dependency importing bare svelte-realtime shares the live server registry,
				//    both at initial optimization and after a late SSR re-optimization.
				const devServer = await createViteServer({
					root: tempRoot, configFile: false, logLevel: 'silent',
					server: { host: '127.0.0.1', port: 0, watch: null },
					optimizeDeps: { noDiscovery: true },
					ssr: { noExternal: ['svelte-realtime', 'ssr-bare-consumer', 'ssr-late-dep'], optimizeDeps: { noDiscovery: false, include: ['ssr-bare-consumer'] } },
					plugins: [realtimePlugin({ typedImports: false, devtools: false })]
				});
				try {
					await devServer.listen();
					const hooksMod = await devServer.ssrLoadModule('/src/hooks.ws.js');
					const ssrDepMod = await devServer.ssrLoadModule('/src/from-ssr-dep.js');
					const ssrOpt = devServer.environments?.ssr?.depsOptimizer;
					assert.ok(ssrOpt?.metadata?.optimized?.['ssr-bare-consumer'],
						'Expected ssr-bare-consumer to be pre-bundled by the SSR optimizer');
					assert.equal(ssrDepMod.register, hooksMod.register, 'SSR-optimized dependency must share the live server runtime');
					assert.equal(await ssrDepMod.call('counter/read', [], { user: { id: 'test' } }), 'from-bare-live');

					const lateMod = await devServer.ssrLoadModule('/src/from-ssr-late.js');
					assert.equal(lateMod.marker, 'late-ssr-dep');
					const deadline = Date.now() + 15000;
					while (Date.now() < deadline && !ssrOpt.metadata?.optimized?.['ssr-late-dep']) {
						await pause(50);
					}
					assert.ok(ssrOpt.metadata?.optimized?.['ssr-late-dep'], 'Expected late CJS SSR dependency to trigger SSR optimization');
					// Force fresh importer evaluation even when the previous module is cached.
					const afterHooksMod = await devServer.ssrLoadModule('/src/hooks.ws.js');
					const afterDepMod = await devServer.ssrLoadModule('/src/from-ssr-dep.js?after');
					assert.equal(afterDepMod.register, afterHooksMod.register, 'SSR-optimized dependency must share the live server runtime after late re-optimization');
					assert.equal(afterDepMod.register, hooksMod.register, 'Live server runtime must stay a single instance across late SSR re-optimization');
					assert.equal(await afterDepMod.call('counter/read', [], { user: { id: 'test' } }), 'from-bare-live');
				} finally {
					await devServer.close();
				}
			} finally {
				for (const link of linkedPeers) await unlink(link).catch(() => {});
				await rm(tempRoot, { recursive: true, force: true });
			}
		});
		return;
	}

	await check('cold WebSocket RPC before any page load', coldRpc);

	if (hmr && adapterMode === 'default') {
		await check('cron keeps ticking after a hooks-only reload', async () => {
			async function waitForTick() {
				const start = await freshRpc('cronTicks', result => result.ok);
				await freshRpc('cronTicks', result => result.ok && result.data > start.data);
			}
			await waitForTick();
			originalHooks = await readFile(hooksFile);
			const source = originalHooks.toString('utf8');
			assert.equal(source.split(hooksAnchor).length, 2, 'hooks.ws anchor must occur once');
			try {
				await writeFile(hooksFile, source.replace(hooksAnchor, "return { id: 'compatibility-cron-reload' };"));
				await freshRpc('connection', result => result.ok && result.data === 'compatibility-cron-reload');
				await waitForTick();
			} finally {
				await writeFile(hooksFile, originalHooks);
			}
			await freshRpc('connection', result => result.ok && result.data === 'compatibility-test');
		});
	}

	browser = await chromium.launch({ headless: true });
	const context = await browser.newContext();
	const pageErrors = [];
	const frames = { sent: [], received: [] };
	pages = [await context.newPage(), await context.newPage()];
	for (const page of pages) {
		page.setDefaultTimeout(15000);
		page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigatedAt.set(page, Date.now()); });
		page.on('pageerror', error => { pageErrors.push(error.message); output += '\nBrowser error: ' + error.stack; });
		page.on('console', message => { output += '\nBrowser console ' + message.type() + ': ' + message.text(); });
		page.on('websocket', ws => {
			if (!new URL(ws.url()).pathname.endsWith('/ws')) return;
			ws.on('framesent', event => frames.sent.push(String(event.payload)));
			ws.on('framereceived', event => frames.received.push(String(event.payload)));
		});
	}
	await check('browser initial live stores', async () => {
		for (const page of pages) {
			const response = await page.goto(origin);
			assert.equal(response.status(), 200);
			const settled = () => expect(async () => {
				await page.waitForFunction(() => window.compat, null, { timeout: 5000 });
				await expect(page.getByTestId('counter')).toHaveText('0', { timeout: 2000 });
			}).toPass({ timeout: 20000 });
			try {
				await settled();
			} catch (error) {
				// On a cold dev optimizer Kit 2.22 imports devalue late, so Vite
				// re-bundles and broadcasts a reload. When that broadcast goes out
				// before the page's HMR socket connects, the page never reloads and
				// keeps chunks from both bundles, which mounts the app twice. Reload
				// once, as a developer would; without the broadcast a double mount
				// still fails.
				if (mode !== 'dev' || !output.includes('optimized dependencies changed. reloading')) throw error;
				console.log('Reloading the first page once: Vite broadcast its optimizer reload before the page connected');
				// That page could not fetch modules of the bundle Vite had replaced.
				for (let i = pageErrors.length; i--;) if (pageErrors[i].startsWith('Failed to fetch dynamically imported module: ')) pageErrors.splice(i, 1);
				await page.reload();
				await settled();
			}
		}
	});
	await check('browser RPC roundtrip', async () => {
		const response = await pages[0].evaluate(() => window.compat.echo('wire-value'));
		assert.deepEqual(response, { value: 'wire-value', token: 'fixture-secret', label: 'initial' });
		assert.ok(frames.sent.some(frame => frame.includes('counter/echo')), 'RPC request crossed /ws');
		assert.ok(frames.received.some(frame => frame.includes('wire-value')), 'RPC response crossed /ws');
	});
	if (viteMajor === '5' && hmr) await check('a generated store refetches after overflow before its first answer', async () => {
		const value = await pages[0].evaluate(() => window.compat.readEarly());
		assert.deepEqual(value, ['fresh snapshot']);
		assert.equal(frames.sent.filter(frame => frame.includes('counter/early')).length, 2);
	});
	await check('server-published live stores', async () => {
		assert.equal(await pages[0].evaluate(() => window.compat.increment(2)), 2);
		for (const page of pages) await expect(page.getByTestId('counter')).toHaveText('2');
	});
	await check('HTTP and WebSocket share state', async () => {
		const response = await readHttpState();
		assert.equal(response.status, 200);
		await sameState((await response.json()).count, 2, 'HTTP reads another count');
	});
	if (kit === '2' && viteMajor !== '5') await check('live file and the index that passes it on need each other', async () => {
		for (const route of ['/boards', '/boards/all']) {
			const response = await fetch(origin + route, { signal: AbortSignal.timeout(60000) });
			assert.equal(response.status, 200, route + ' answers ' + response.status);
		}
		// Loading the pages can make vite dev reload and close the socket.
		assert.deepEqual((await freshRpc('boards/list', result => result.ok)).data, 'n1');
	});
	await check('devtools runtime', async () => {
		for (const page of pages) {
			if (mode === 'dev' && devtools) {
				await page.waitForFunction(() => window.__svelte_realtime_devtools);
				await expect(page.locator('#svelte-realtime-devtools')).toHaveCount(1);
				await page.keyboard.press('Control+Shift+L');
				await expect(page.locator('#svelte-realtime-devtools')).toBeVisible();
			} else {
				assert.equal(await page.evaluate(() => typeof window.__svelte_realtime_devtools), 'undefined');
				await expect(page.locator('#svelte-realtime-devtools')).toHaveCount(0);
			}
		}
	});
	const counterReloads = () => output.match(/Hot-reloaded: src\/live\/counter\b/g)?.length ?? 0;
	let reloadsBeforeEdit = 0;
	if (hmr) {
		await check('HMR replaces and removes handlers', async () => {
			reloadsBeforeEdit = counterReloads();
			const initial = await rpc('removed');
			assert.equal(initial.ok, true, JSON.stringify(initial));
			assert.equal(initial.data, 'original');
			originalSource = await readFile(liveFile);
			const source = originalSource.toString('utf8');
			const anchor = "export const removed = live(() => 'original');";
			assert.equal(source.split(anchor).length, 2, 'HMR source anchor must occur once');
			const changed = source.replace(anchor, "export const added = live(() => 'replacement');")
				.replace("label: 'initial'", "label: 'updated'");
			await writeFile(liveFile + '.next', changed);
			await rename(liveFile + '.next', liveFile);
			assert.equal((await readFile(liveFile, 'utf8')).includes(anchor), false, 'HMR edit reached disk');
			const deadline = Date.now() + 15000;
			let lastResult;
			while (Date.now() < deadline) {
				try {
					if (socket.readyState !== WebSocket.OPEN) await connectSocket(origin);
					const added = await rpc('added');
					if (added.ok === true) {
						assert.equal(added.data, 'replacement', RELOAD + ': ' + JSON.stringify(added));
						const removed = await rpc('removed');
						assert.equal(removed.ok, false, RELOAD + ': ' + JSON.stringify(removed));
						assert.equal(removed.code, UNREGISTERED, RELOAD + ': ' + JSON.stringify(removed));
						const relabeled = await rpc('echo', ['changed']);
						assert.equal(relabeled.data?.label, 'updated', RELOAD + ': ' + JSON.stringify(relabeled));
						return;
					}
					lastResult = JSON.stringify(added);
				} catch (error) {
					// Kit can restart the socket after the new handler already answered.
					// Repeat the entire read-only probe on one connection. A wrong
					// reply or a timeout on an open socket must still fail immediately.
					if (error instanceof assert.AssertionError || socket.readyState === WebSocket.OPEN) throw error;
					lastResult = error.message;
				}
				await pause(100);
			}
			assert.fail(RELOAD + ': ' + lastResult);
		});
		await check('live stores after HMR', async () => {
			// A full SSR graph reload may recreate module-scoped state. All
			// reconnected stores must agree with the actual server baseline.
			const response = await readHttpState();
			assert.equal(response.status, 200);
			const baseline = (await response.json()).count;
			assert.equal(typeof baseline, 'number');
			for (const page of pages) {
				await showsHttpCount(page, baseline);
				await page.waitForFunction(() => window.compat);
			}
			const count = await pages[0].evaluate(() => window.compat.increment(3));
			await sameState(count, baseline + 3, 'the RPC count differs from the HTTP count');
			for (const page of pages) await expect(page.getByTestId('counter')).toHaveText(String(count));
			const after = await readHttpState();
			assert.equal(after.status, 200);
			await sameState((await after.json()).count, count, 'HTTP reads another count');
		});
		await check('one registry reload per live-file save', () => {
			// Vite can report one save once per spelling of the file's path.
			const reloads = counterReloads() - reloadsBeforeEdit;
			assert.equal(reloads, 1, 'The single edit reloaded the registry ' + reloads + ' times');
		});
	}
	if (hmr) {
		await check('route-only HMR shares HTTP and WebSocket state', async () => {
			originalRoute = await readFile(routeFile);
			const route = originalRoute.toString('utf8');
			const anchor = 'Response.json({ count: state.count, instance: state.instance })';
			assert.equal(route.split(anchor).length, 2, 'Route source anchor must occur once');
			const changed = route.replace(anchor, "Response.json({ count: state.count, instance: state.instance }, { headers: { 'x-route-version': 'updated' } })");
			// Vite 5 reloads both documents on a route edit. The updated HTTP
			// handler can answer before either browser even starts navigating.
			// Subscribe before saving so the increment runs once on the new pages.
			const navigations = installedViteMajor === 5
				? pages.map(page => page.waitForEvent('framenavigated', frame => frame === page.mainFrame()))
				: [];
			await Promise.all([...navigations, writeFile(routeFile, changed)]);
			assert.notEqual(hash(await readFile(routeFile)), hash(originalRoute), 'Route edit reached disk');
			const deadline = Date.now() + 15000;
			let response;
			while (Date.now() < deadline) {
				response = await readHttpState();
				if (response.headers.get('x-route-version') === 'updated') break;
				await response.arrayBuffer();
				await pause(100);
			}
			assert.equal(response.headers.get('x-route-version'), 'updated', 'Route HMR did not execute: x-route-version ' + response.headers.get('x-route-version'));
			assert.equal(response.status, 200);
			await response.arrayBuffer();
			// A fresh socket must see the current registry even after route reloads.
			await connectSocket(origin);
			const echoed = await rpc('echo', ['route-reload']);
			assert.equal(echoed.ok, true, RELOAD + ': ' + JSON.stringify(echoed));
			assert.deepEqual(echoed.data, { value: 'route-reload', token: 'fixture-secret', label: 'updated' }, RELOAD + ': ' + JSON.stringify(echoed));
			const baselineResponse = await readHttpState();
			assert.equal(baselineResponse.status, 200);
			const baseline = (await baselineResponse.json()).count;
			assert.equal(typeof baseline, 'number');
			for (const page of pages) {
				await showsHttpCount(page, baseline);
				await page.waitForFunction(() => window.compat);
			}
			const count = await pages[0].evaluate(() => window.compat.increment(5));
			await sameState(count, baseline + 5, 'the RPC count differs from the HTTP count');
			for (const page of pages) await expect(page.getByTestId('counter')).toHaveText(String(count));
			const after = await readHttpState();
			assert.equal(after.status, 200);
			await sameState((await after.json()).count, count, 'HTTP reads another count');
		});
	}
	if (hmr) {
		async function waitForRpc(name, accepts) {
			const deadline = Date.now() + 15000;
			let result;
			while (Date.now() < deadline) {
				try {
					if (socket.readyState !== WebSocket.OPEN) await connectSocket(origin);
					result = await rpc(name);
					if (accepts(result)) return result;
				} catch (error) { if (socket.readyState === WebSocket.OPEN) throw error; }
				await pause(100);
			}
			throw new Error(RELOAD + ': RPC did not reach expected state: ' + name + ' ' + JSON.stringify(result));
		}
		// Vite 5 answers a new or removed live file with a full page reload.
		// Drive a page only once neither the file event nor a navigation is recent.
		async function settledPages(changedAt) {
			const deadline = Date.now() + 15000;
			for (const page of pages) {
				while (Date.now() - Math.max(changedAt, navigatedAt.get(page) ?? 0) < 1500) {
					assert.ok(Date.now() < deadline, 'The page kept reloading');
					await pause(100);
				}
				await page.waitForFunction(() => window.compat);
			}
		}
		async function sharedStores(changedAt) {
			await settledPages(changedAt);
			const response = await readHttpState({ cold: true });
			assert.equal(response.status, 200);
			const baseline = (await response.json()).count;
			assert.equal(typeof baseline, 'number');
			for (const page of pages) await showsHttpCount(page, baseline);
			const count = await pages[0].evaluate(() => window.compat.increment(1));
			await sameState(count, baseline + 1, 'the RPC count differs from the HTTP count');
			for (const page of pages) await expect(page.getByTestId('counter')).toHaveText(String(count));
			const after = await readHttpState();
			assert.equal(after.status, 200);
			await sameState((await after.json()).count, count, 'HTTP reads another count');
			return count;
		}
		// Read a separate, unchanged live module after each edit. A callable RPC
		// alone does not establish that its scheduled callback is still running.
		async function scheduledTick(expectedJobs = 2) {
			const first = await freshRpc('scheduling/status', result => result.ok);
			const next = await freshRpc('scheduling/status', result => result.ok &&
				result.data.instance === first.data.instance && result.data.jobs === expectedJobs && result.data.ticks > first.data.ticks);
			return next.data;
		}
		if (viteMajor === '5') report.cronFileChanges = { before: await scheduledTick(2) };
		await check('new live files share HTTP and WebSocket state', async () => {
			await assert.rejects(readFile(addedFile), { code: 'ENOENT' });
			ownsAddedFile = true;
			const addedAt = Date.now();
			await writeFile(addedFile,
				"import { live } from 'svelte-realtime/server';\n" +
				"import { state } from '../lib/server/state.js';\n" +
				"export const read = live(() => state.count);\n" +
				"export const extraTick = live.cron('* * * * * *', 'compat:extra-clock', () => { globalThis.__kitCompatExtraCronTicks = (globalThis.__kitCompatExtraCronTicks || 0) + 1; });\n"
			);
			await waitForRpc('extra/read', result => result.ok === true);
			const count = await sharedStores(addedAt);
			// The reload may close the socket only after the call above was answered.
			const read = await waitForRpc('extra/read', result => result.ok === true);
			await sameState(read.data, count, 'the new live file reads another count');
		});
		if (viteMajor === '5') await check('existing cron jobs fire after adding a live file', async () => {
			const added = await scheduledTick(3);
			const extraStarted = await freshRpc('scheduling/status', result => result.ok &&
				result.data.jobs === 3 && result.data.extraTicks > report.cronFileChanges.before.extraTicks);
			report.cronFileChanges.added = { ...added, extraTicks: extraStarted.data.extraTicks };
		});
		await check('removed live files unregister without splitting state', async () => {
			const removedAt = Date.now();
			await unlink(addedFile);
			await waitForRpc('extra/read', result => result.ok === false && result.code === UNREGISTERED);
			await sharedStores(removedAt);
		});
		if (viteMajor === '5') await check('existing cron jobs fire after removing a live file', async () => {
			const removed = await scheduledTick(2);
			const frozenExtraTicks = removed.extraTicks;
			const later = await freshRpc('scheduling/status', result => result.ok &&
				result.data.instance === removed.instance && result.data.jobs === 2 && result.data.ticks >= removed.ticks + 2);
			assert.equal(later.data.extraTicks, frozenExtraTicks, 'The removed live module cron job kept ticking after removal');
			report.cronFileChanges.removed = later.data;
		});
		// The adapter closes connections when it reloads the hooks, which can
		// land after the reload a check waited for, so each call may reconnect.
		async function registryAnswers(label) {
			const echoed = await freshRpc('echo', result => result.ok === true, ['hooks']);
			assert.deepEqual(echoed.data, { value: 'hooks', token: 'fixture-secret', label }, RELOAD + ': ' + JSON.stringify(echoed));
			const removed = await freshRpc('removed', result => result.ok === false);
			assert.equal(removed.code, UNREGISTERED, RELOAD + ': ' + JSON.stringify(removed));
			const added = await freshRpc('added', result => result.ok === true);
			assert.equal(added.data, 'replacement', RELOAD + ': ' + JSON.stringify(added));
		}
		// The label the live module answers with once the checks above have run.
		let liveLabel = 'updated';
		await check('broken live modules recover without splitting state', async () => {
			const working = await readFile(liveFile, 'utf8');
			assert.equal(working.split("label: 'updated'").length, 2, 'Repair anchor must occur once');
			// A broken save keeps the handlers that are loaded; load this one first.
			await freshRpc('echo', result => result.ok === true && result.data.label === 'updated', ['hooks']);
			const broken = output.length;
			const brokenAt = Date.now();
			await writeFile(liveFile, working + '\nexport const broken = live(() => {;\n');
			try {
				const deadline = Date.now() + 15000;
				while (Date.now() < deadline && !/HMR failed for src\/live\/counter/.test(output.slice(broken))) await pause(100);
				assert.match(output.slice(broken), /HMR failed for src\/live\/counter/, 'The broken save did not report a failed reload');
				// The previous handlers keep serving while the module is broken.
				await freshRpc('echo', result => result.ok === true && result.data.label === 'updated', ['hooks']);
				await sharedStores(brokenAt);
			} catch (error) {
				// Later checks start from the working module, not the broken one.
				await writeFile(liveFile, working);
				throw error;
			}
			const repairedAt = Date.now();
			await writeFile(liveFile, working.replace("label: 'updated'", "label: 'repaired'"));
			await freshRpc('echo', result => result.ok === true && result.data.label === 'repaired', ['hooks']);
			await registryAnswers('repaired');
			liveLabel = 'repaired';
			await sharedStores(repairedAt);
		});
		await check('hooks.ws edits keep live handlers and shared state', async () => {
			originalHooks = await readFile(hooksFile);
			const source = originalHooks.toString('utf8');
			assert.equal(source.split(hooksAnchor).length, 2, 'hooks.ws anchor must occur once');
			assert.equal((await freshRpc('connection', result => result.ok === true)).data, 'compatibility-test');
			const editedAt = Date.now();
			await writeFile(hooksFile, source.replace(hooksAnchor, "return { id: 'compatibility-test-edited' };"));
			await freshRpc('connection', result => result.ok === true && result.data === 'compatibility-test-edited');
			await registryAnswers(liveLabel);
			await sharedStores(editedAt);
		});
		await check('deleted and recreated hooks.ws restore live handlers and shared state', async () => {
			// The edited handler serves a fresh connection right before the unlink.
			await freshRpc('connection', result => result.ok === true && result.data === 'compatibility-test-edited');
			const deleted = output.length;
			await unlink(hooksFile);
			// The deletion must reach the server before the file returns. Some
			// adapter versions print the missing file. Others drop the handler
			// silently: a connection that opens and then gets no answer, or an
			// answer from another handler, observes it. A failed open or a close
			// is no evidence, since every reload closes sockets.
			let lastAnswer = 'no connection opened';
			const observed = async () => {
				if (/hooks\.ws/.test(output.slice(deleted))) return true;
				try { await connectSocket(origin, { probe: true }); } catch { return false; }
				try {
					const result = await rpc('connection');
					lastAnswer = 'connection ' + JSON.stringify(result);
					return !(result.ok === true && result.data === 'compatibility-test-edited');
				} catch (error) {
					lastAnswer = error.message;
					return /^RPC timed out/.test(error.message) && socket.readyState === WebSocket.OPEN;
				}
			};
			const deadline = Date.now() + 30000;
			let seen = false;
			while (Date.now() < deadline && !(seen = await observed())) await pause(200);
			assert.ok(seen, RELOAD + ': the server did not observe the hooks.ws deletion; last answer ' + lastAnswer);
			await pause(500);
			const recreatedAt = Date.now();
			await writeFile(hooksFile, originalHooks.toString('utf8').replace(hooksAnchor, "return { id: 'compatibility-test-recreated' };"));
			await freshRpc('connection', result => result.ok === true && result.data === 'compatibility-test-recreated');
			await registryAnswers(liveLabel);
			await sharedStores(recreatedAt);
		});
		if (kit === '3') await check('cron and effects do not double-fire after reloads', async () => {
			const fired = await freshRpc('triggerEffect', result => result.ok === true);
			await pause(150);
			const audit = (await freshRpc('reloadAudit', result => result.ok === true && result.data.effectCalls > fired.data.before)).data;
			report.reloadAudit = audit;
			assert.equal(audit.effectCalls - fired.data.before, 1, 'live.effect fired more than once per publish after reloads: ' + JSON.stringify(audit));
			assert.ok(audit.secSlotCount >= 1, '2-second cron never fired: ' + JSON.stringify(audit));
			assert.ok(audit.minSlotCount >= 1, '1-minute cron never fired: ' + JSON.stringify(audit));
			assert.equal(audit.maxSecSlot, 1, '2-second cron double-fired in one slot across reloads: ' + JSON.stringify(audit));
			assert.equal(audit.maxMinSlot, 1, '1-minute cron double-fired in one slot across reloads: ' + JSON.stringify(audit));
		});
		if (viteMajor === '5') await check('Vite 5 honors the application server alias during dependency resolution', async () => {
			const { resolveConfig } = requireFixture('vite');
			const { default: realtimePlugin } = await import(pathToFileURL(requireFixture.resolve('svelte-realtime/vite')).href);
			const mock = path.join(fixture, 'src/lib/server/state.js');
			const config = await resolveConfig({
				root: fixture, configFile: false, logLevel: 'silent',
				resolve: { alias: [{ find: /^svelte-realtime\/server$/, replacement: mock }] },
				plugins: [realtimePlugin({ emitTypes: false, devtools: false })]
			}, 'serve');
			const resolveClient = config.createResolver();
			const importer = path.join(fixture, 'src/live/counter.js');
			const subpath = await resolveClient('svelte-realtime/server', importer);
			assert.equal(await realpath(subpath), await realpath(mock));
			assert.equal(await resolveClient('svelte-realtime', importer), subpath);
		});
		if (viteMajor === '5') await check('Vite 5 resolves SSR externalization conflict warnings for true, string list, and RegExp', async () => {
			const { resolveConfig } = requireFixture('vite');
			const { default: realtimePlugin } = await import(pathToFileURL(requireFixture.resolve('svelte-realtime/vite')).href);
			const svelteLike = () => ({
				name: 'mock-vite-plugin-svelte',
				config: () => ({ ssr: { external: [], noExternal: ['svelte'] } })
			});
			const makeLogger = () => {
				const warned = [];
				return {
					warned,
					info() {}, warn() {}, error() {}, clearScreen() {},
					warnOnce(message) { warned.push(message); },
					hasErrorLogged: () => false, hasWarned: false
				};
			};
			for (const [label, noExternal, shouldWarn] of [
				['true', true, true],
				['string list matching', ['svelte-realtime'], true],
				['string list unrelated', ['unrelated-pkg'], false],
				['RegExp matching', /^svelte-realtime$/, true],
				['RegExp unrelated', /^unrelated-pkg$/, false]
			]) {
				const customLogger = makeLogger();
				const resolved = await resolveConfig({
					root: fixture, configFile: false, customLogger,
					ssr: { external: true, noExternal },
					plugins: [realtimePlugin({ typedImports: false, devtools: false }), svelteLike()]
				}, 'serve');
				assert.deepEqual(resolved.ssr.external, [true], 'Vite 5 merged external for ' + label);
				assert.equal(customLogger.warned.length, shouldWarn ? 1 : 0, 'Vite 5 warning count for ' + label);
				if (shouldWarn) assert.match(customLogger.warned[0], /Set ssr\.external to an array containing 'svelte-realtime\/server'/);
			}
			const clearLogger = makeLogger();
			await resolveConfig({
				root: fixture, configFile: false, customLogger: clearLogger,
				ssr: { external: ['svelte-realtime/server'], noExternal: true },
				plugins: [realtimePlugin({ typedImports: false, devtools: false }), svelteLike()]
			}, 'serve');
			assert.equal(clearLogger.warned.length, 0, 'Explicit ssr.external array should suppress the warning');
		});
		if (viteMajor === '5') await check('Vite 5 invalidates shared state after resolving a live handler', async () => {
			async function httpInstance() {
				const response = await readHttpState();
				assert.equal(response.status, 200);
				return (await response.json()).instance;
			}
			const before = await httpInstance();
			const resolved = await freshRpc('instance', reply => reply.ok);
			assert.equal(resolved.data, before, 'HTTP and the resolved handler must start in the same module');
			originalState = await readFile(stateFile);
			const source = originalState.toString('utf8');
			const anchor = 'instance: randomUUID()';
			assert.equal(source.split(anchor).length, 2, 'Shared-state edit must have one target');
			await writeFile(stateFile, source.replace(anchor, "instance: 'after-invalidation-' + randomUUID()"));
			const deadline = Date.now() + 20000;
			let after;
			do {
				after = await httpInstance();
				if (after.startsWith('after-invalidation-')) break;
				await pause(100);
			} while (Date.now() < deadline);
			assert.match(after, /^after-invalidation-/, 'The updated state module never reached HTTP');
			const updated = await freshRpc('instance', reply => reply.ok && reply.data === after);
			assert.equal(updated.data, after, 'The resolved handler did not observe the same new module as HTTP');
		});
	}
	await check('browser has no runtime errors', () => assert.deepEqual(pageErrors, []));
	await check('no unsupported HTML hook warning', () => {
		assert.doesNotMatch(output, /following plugins[\s\S]{0,500}transformIndexHtml/i);
	});
	if (hmr) await check('HMR closes sockets with a restart code and no Cloudflare Tunnel warning', () => {
		assert.doesNotMatch(output, /Cloudflare-Tunnel|Set-Cookie on 101|svti\.me\/cf-cookies/i);
		// The reloads above close open sockets; the client treats only 1001 and
		// 1012 as an expected restart.
		assert.ok(report.serverCloseCodes.includes(1012), 'No server close with 1012 during HMR: ' + JSON.stringify(report.serverCloseCodes));
		const unexpected = report.serverCloseCodes.filter(code => code !== 1001 && code !== 1012);
		assert.deepEqual(unexpected, [], 'Server closes used codes the client warns about: ' + JSON.stringify(report.serverCloseCodes));
	});
}

try {
	await runFixture();
	report.status = report.checks.some(entry => entry.status === 'known-adapter-failure') ? 'known-adapter-failure' : 'passed';
} catch (error) {
	report.status = 'failed';
	report.error = error.stack || String(error);
	console.error(report.error + '\n' + output);
	process.exitCode = 1;
} finally {
	try {
		await browser?.close();
		if (socket) socket.closedByRunner = true;
		socket?.terminate();
		await stopChild();
	} finally {
		if (originalSource) {
			await unlink(liveFile + '.next').catch(error => {
				if (error.code !== 'ENOENT') throw error;
			});
			await writeFile(liveFile, originalSource);
			assert.equal(hash(await readFile(liveFile)), hash(originalSource), 'HMR source restored byte for byte');
		}
		if (originalHooks) {
			await writeFile(hooksFile, originalHooks);
			assert.equal(hash(await readFile(hooksFile)), hash(originalHooks), 'hooks.ws restored byte for byte');
		}
		if (originalRoute) {
			await writeFile(routeFile, originalRoute);
			assert.equal(hash(await readFile(routeFile)), hash(originalRoute), 'Route source restored byte for byte');
		}
		if (ownsAddedFile) {
			await unlink(addedFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
		}
		if (originalState) {
			await writeFile(stateFile, originalState);
			assert.equal(hash(await readFile(stateFile)), hash(originalState), 'Shared state restored byte for byte');
		}
		if (probeSsr) await rm(ssrCache, { recursive: true, force: true });
		report.output = output;
		await mkdir(path.dirname(reportPath), { recursive: true });
		await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
		console.log('Report: ' + reportPath);
	}
}
