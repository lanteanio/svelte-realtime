// @ts-check
import { win32, join } from 'node:path';
import { lstatSync, readFileSync, rmSync } from 'node:fs';

// Keep this dependency-free. The installed adapter probes the actual addon
// after installation, but its platform requirements apply before sv or git runs.
/**
 * @param {string} platform
 * @param {string} arch
 * @param {() => string | undefined} readGlibc
 * @returns {string | null}
 */
export function scaffoldPlatformError(platform, arch, readGlibc) {
	const desktop = platform === 'win32' && arch === 'x64';
	const unix = (platform === 'linux' || platform === 'darwin') && (arch === 'x64' || arch === 'arm64');
	if (!desktop && !unix) {
		return 'The pinned native addon does not support ' + platform + '/' + arch + '. Use Windows x64, macOS x64 or arm64, or Linux x64 or arm64 with glibc >= 2.38.';
	}
	if (platform !== 'linux') return null;
	let version;
	try { version = readGlibc(); } catch {}
	const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(version || '');
	if (match && (+match[1] > 2 || (+match[1] === 2 && +match[2] >= 38))) return null;
	const found = match ? 'glibc ' + version : 'musl or unknown libc';
	return 'The pinned native addon requires glibc >= 2.38 on Linux. Found ' + found + '. Use Debian 13 or another supported glibc distribution.';
}

export const VALID_NAME_RE = /^[a-zA-Z0-9_-]+$/;
const VALID_TEMPLATES = ['minimal', 'example', 'demo'];

// The published CLI installs its own version. Its package.json travels with
// the tarball, unlike the development lockfile. The adapter peer range is a
// lower bound, so keep the tested adapter and native archive explicit.
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const extensions = pkg.devDependencies?.['svelte-adapter-uws-extensions'];
export const SCAFFOLD_ADAPTER_SPEC = 'svelte-adapter-uws@0.6.0-next.99';
export const SCAFFOLD_REALTIME_SPEC = 'svelte-realtime@' + pkg.version;
export const SCAFFOLD_EXTENSIONS_SPEC = extensions && 'svelte-adapter-uws-extensions@' + extensions.replace(/^\^/, '');
export const SCAFFOLD_UWS_SPEC =
	'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.69.0.tar.gz';
// Pinned so generated configuration stays on the SvelteKit 3 scaffold this
// release was verified against.
export const SCAFFOLD_SV_SPEC = 'sv@1.1.1';

/**
 * Fetch one immutable template without checking out the remote default branch.
 * No package-manager or template code runs until the detached identity matches.
 * @param {{ repository: string, revision: string, dest: string, run: (file: string, args: string[], cwd?: string) => void, readHead?: (dest: string) => string, cleanup?: (dest: string) => void }} input
 */
export function checkoutDemoTemplate({ repository, revision, dest, run, readHead = directory => readFileSync(join(directory, '.git', 'HEAD'), 'utf8').trim(), cleanup = directory => rmSync(directory, { recursive: true, force: true }) }) {
	if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('The demo template requires a full immutable commit ID');
	const existedBefore = lstatSync(dest, { throwIfNoEntry: false }) !== undefined;
	try {
		run('git', ['clone', '--no-checkout', '--no-recurse-submodules', '--filter=blob:none', '--no-tags', repository, dest]);
		run('git', ['fetch', '--no-tags', '--no-recurse-submodules', '--depth=1', 'origin', revision], dest);
		run('git', ['checkout', '--detach', '--no-recurse-submodules', revision], dest);
		if (readHead(dest) !== revision) throw new Error('The demo template checkout does not match its pinned commit');
	} catch (error) {
		if (!existedBefore) {
			try { cleanup(dest); } catch {}
		}
		throw error;
	}
}

// Owned once and embedded into the generated hooks file. Documentation and
// transcript generation consume these fields instead of maintaining a second
// prose approximation that can contradict the runtime warning.
export const SCAFFOLD_AUTH_WARNING = Object.freeze({
	code: 'SR-ONBOARD-001',
	title: 'Scaffold authentication is still permissive',
	body:
		'Every connection receives a random UUID. Replace upgrade() in src/hooks.ws.ts and delete SCAFFOLD_PLACEHOLDER before deployment.'
});

/**
 * Yarn looks the adapter's exact uWebSockets.js version up on the npm registry,
 * which does not carry it, so a yarn app resolves it to the release archive.
 * @param {Record<string, any>} manifest
 */
export function withNativeResolution(manifest) {
	return { ...manifest, resolutions: { ...manifest.resolutions, 'uWebSockets.js': SCAFFOLD_UWS_SPEC } };
}

/**
 * The install argument for the release archive. Yarn 2 and later refuse a bare
 * URL and need the package named; npm, pnpm and bun take the URL as it is.
 * @param {string} agent
 */
export function nativeInstallSpec(agent) {
	return agent === 'yarn' ? 'uWebSockets.js@' + SCAFFOLD_UWS_SPEC : SCAFFOLD_UWS_SPEC;
}

/**
 * The adapter's build resolves modules through Node, which Yarn's Plug'n'Play
 * linker does not serve, so a yarn app installs into node_modules. Yarn 1
 * ignores .yarnrc.yml. An existing file keeps its settings: the line is added
 * when it names no linker, and a file that picks another linker is left as it
 * is and reported in `linker`.
 * @param {string | null} existing - Current .yarnrc.yml content, or null when there is none
 * @returns {{ content: string | null, linker: string | null }} New content to write (null: leave the file), and the other linker it sets
 */
export function withNodeModulesLinker(existing) {
	if (existing === null) return { content: 'nodeLinker: node-modules\n', linker: null };
	const match = existing.match(/^nodeLinker[ \t]*:[ \t]*(.*?)[ \t]*\r?$/m);
	if (match) {
		const linker = match[1].replace(/^(['"])(.*)\1$/, '$2');
		return { content: null, linker: linker === 'node-modules' ? null : linker };
	}
	const eol = existing.includes('\r\n') ? '\r\n' : '\n';
	const separator = existing === '' || existing.endsWith('\n') ? '' : eol;
	return { content: existing + separator + 'nodeLinker: node-modules' + eol, linker: null };
}

/**
 * The generated configuration uses svelte-adapter-uws only, so drop the
 * adapter-auto entry `sv create` lists. Other entries keep their order.
 * @param {any} manifest - Parsed package.json of the generated project
 * @returns {any}
 */
export function withoutAdapterAuto(manifest) {
	const next = { ...manifest };
	for (const field of ['dependencies', 'devDependencies']) {
		if (!next[field] || !('@sveltejs/adapter-auto' in next[field])) continue;
		next[field] = { ...next[field] };
		delete next[field]['@sveltejs/adapter-auto'];
	}
	return next;
}

/**
 * vite preview serves the pages but answers the WebSocket with 404. Run the
 * adapter's own server instead, so the script SvelteKit names after a build
 * starts a working app.
 * @param {Record<string, any>} manifest
 * @param {string} [command]
 */
export function withNodePreview(manifest, command = 'node build') {
	return { ...manifest, scripts: { ...manifest.scripts, preview: command } };
}

/**
 * Apply an edit to package.json text and keep the indentation it uses.
 * @param {string} source
 * @param {(manifest: Record<string, any>) => Record<string, any>} edit
 */
export function editManifest(source, edit) {
	const indent = source.match(/^[ \t]+/m)?.[0] ?? '  ';
	return JSON.stringify(edit(JSON.parse(source)), null, indent) + '\n';
}

export function formatScaffoldAuthWarning() {
	const warning = SCAFFOLD_AUTH_WARNING;
	return '[' + warning.code + '] ' + warning.title + ': ' + warning.body;
}

/**
 * Render the exact statement embedded in the generated hook. This keeps
 * quoting and punctuation under the same owned contract as docs and tests.
 */
export function renderScaffoldAuthWarningStatement() {
	return `console.warn(${JSON.stringify(formatScaffoldAuthWarning())});`;
}

/**
 * Execute a binary provided by the freshly installed project.
 * @param {'npm' | 'pnpm' | 'yarn' | 'bun'} agent
 * @param {string} binary
 */
export function packageExecArgs(agent, binary) {
	if (agent === 'npm') return ['exec', '--', binary];
	if (agent === 'bun') return ['x', binary];
	return ['exec', binary];
}

/**
 * Command and arguments that run `sv create` using the detected package
 * manager. Bun-only environments have no npx; Yarn 1 has no yarn dlx.
 * @param {'npm' | 'pnpm' | 'yarn' | 'bun'} agent
 * @param {string} svSpec
 * @param {string} name
 * @returns {{ file: string, args: string[] }}
 */
export function svCreateCommand(agent, svSpec, name) {
	const createArgs = [svSpec, 'create', name, '--template', 'minimal', '--types', 'ts', '--no-add-ons', '--no-install'];
	if (agent === 'bun') return { file: 'bunx', args: createArgs };
	if (agent === 'pnpm') return { file: 'pnpm', args: ['dlx', ...createArgs] };
	return { file: 'npx', args: ['-y', ...createArgs] };
}

/**
 * The one verification path shared by every template. Keeping the command
 * runner injected makes the real order executable under test without invoking
 * package managers or the network.
 * @param {{
 *   agent: 'npm' | 'pnpm' | 'yarn' | 'bun',
 *   dest: string,
 *   run: (file: string, args: string[], cwd?: string) => void,
 *   onStep?: (message: string) => void,
 *   onSuccess?: (message: string) => void
 * }} input
 */
export function runScaffoldVerification({
	agent,
	dest,
	run,
	onStep = () => {},
	onSuccess = () => {}
}) {
	onStep('Checking Node, OS, architecture, libc, and uWebSockets.js');
	run(agent, packageExecArgs(agent, 'svelte-adapter-uws-preflight'), dest);
	onStep('Building the production app');
	run(agent, ['run', 'build'], dest);
	onSuccess('Production build verified');
}

/**
 * The command line that runs file with args through cmd.exe, which .cmd and
 * .bat files need on Windows. cmd.exe and a .cmd shim each read ^ as an escape
 * character, so an unquoted `pkg@^1.2.3` reaches the package manager as
 * `pkg@1.2.3`. Quoting keeps ^, &, |, <, >, parentheses and spaces literal.
 * What quoting cannot protect is refused: a double quote, %, !, a line break,
 * or a trailing backslash.
 * @param {string} file
 * @param {string[]} args
 * @returns {string}
 */
export function cmdLine(file, args) {
	return [file, ...args].map((arg) => {
		if (/["%!\r\n]|\\$/.test(arg)) throw new Error(`Argument cannot be passed through cmd.exe: ${arg}`);
		return arg === '' || /[\s^&|<>()]/.test(arg) ? `"${arg}"` : arg;
	}).join(' ');
}

/**
 * Read an environment variable the way Windows does, ignoring case. A copied
 * process.env is a plain object, so `env.PATH` misses a `Path` key.
 * @param {Record<string, string | undefined>} env
 * @param {string} key
 */
function winEnv(env, key) {
	const upper = key.toUpperCase();
	for (const name of Object.keys(env)) if (name.toUpperCase() === upper) return env[name];
	return undefined;
}

/**
 * Find the file Windows would run for a bare command name: every PATH
 * directory in order, each with every PATHEXT extension in order. Package
 * managers come as .cmd shims (npm, or pnpm and yarn through corepack) or as
 * native executables (the bun installer's bun.exe, standalone pnpm.exe), so
 * no single extension can be assumed. Only PATHEXT extensions that can be
 * launched here (.com, .exe, .bat, .cmd) count; a pnpm.js earlier on PATH is
 * passed over. Relative and drive-relative entries (`.`, `bin`, `C:foo`) are
 * skipped, so the working directory is never searched and a file in the
 * project being created cannot stand in for the package manager. Returns
 * null when nothing matches.
 * @param {string} name
 * @param {Record<string, string | undefined>} env
 * @param {(path: string) => boolean} isFile
 * @returns {string | null}
 */
export function findWindowsCommand(name, env, isFile) {
	const listed = (winEnv(env, 'PATHEXT') || '')
		.split(';')
		.map((ext) => ext.trim().toLowerCase())
		.filter((ext) => RUNNABLE_EXTS.includes(ext));
	const exts = listed.length ? listed : RUNNABLE_EXTS;
	for (const dir of splitWindowsPath(winEnv(env, 'PATH') || '')) {
		if (!win32.isAbsolute(dir) || /^[A-Za-z]:(?![\\/])/.test(dir)) continue;
		for (const ext of exts) {
			const candidate = win32.join(dir, name + ext);
			if (isFile(candidate)) return candidate;
		}
	}
	return null;
}

const RUNNABLE_EXTS = ['.com', '.exe', '.bat', '.cmd'];

/**
 * Split a Windows PATH value into directories. A double-quoted entry may
 * contain `;`; the quotes themselves are not part of the directory.
 * @param {string} value
 * @returns {string[]}
 */
function splitWindowsPath(value) {
	const dirs = [];
	let current = '';
	let quoted = false;
	for (const char of value) {
		if (char === '"') quoted = !quoted;
		else if (char === ';' && !quoted) {
			dirs.push(current.trim());
			current = '';
		} else current += char;
	}
	dirs.push(current.trim());
	return dirs.filter(Boolean);
}

/**
 * How to launch name with args on Windows without handing the arguments to a
 * shell unquoted. A native executable runs directly with an args array. A
 * .cmd or .bat file can only run under cmd.exe (Node refuses it otherwise),
 * so it gets one command line built by cmdLine and no args array.
 * @param {string} name
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {(path: string) => boolean} isFile
 * @returns {{ file: string, args: string[], shell: boolean }}
 */
export function windowsCommand(name, args, env, isFile) {
	const file = findWindowsCommand(name, env, isFile);
	if (!file) throw new Error(`${name} was not found on PATH`);
	if (/\.(cmd|bat)$/i.test(file)) return { file: cmdLine(file, args), args: [], shell: true };
	return { file, args, shell: false };
}

/**
 * Maintainer-owned clean first-run transcript. Package-manager and Vite noise
 * is intentionally omitted; every line here is a checkpoint the ecosystem
 * itself owns and accepts as the expected newcomer handoff.
 */
export function renderFirstRunTranscript({ name = 'my-app', agent = 'npm' } = {}) {
	return [
		'Checking Node, OS, architecture, libc, and uWebSockets.js',
		'preflight OK - Node, platform/libc, and the pinned native addon are ready.',
		'Building the production app',
		'Production build verified',
		`Verified. cd ${name} && ${agent} run dev`,
		'First browser connection (expected until authentication is replaced):',
		formatScaffoldAuthWarning()
	].join('\n');
}

/**
 * Current sv projects pass SvelteKit options directly in vite.config.ts.
 * Kit 3 rejects a separate svelte.config.js.
 */
export function renderViteConfig() {
	return `import adapter from 'svelte-adapter-uws';
import { sveltekit } from '@sveltejs/kit/vite';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
import { defineConfig } from 'vite';

export default defineConfig({
\tplugins: [
\t\tsveltekit({
\t\t\tadapter: adapter({ websocket: true })
\t\t}),
\t\tuws(),
\t\trealtime()
\t]
});
`;
}

/**
 * The README of a minimal or example project. It replaces the sv starter text,
 * which describes vite preview and choosing an adapter.
 * @param {{ name: string, agent: string, template: string }} input
 */
export function renderReadme({ name, agent, template }) {
	const example = template === 'example';
	return `# ${name}

A SvelteKit app with realtime server functions. Read the [svelte-realtime docs](https://svelte-realtime.dev).

## Develop

\`\`\`sh
${agent} run dev
\`\`\`

${example ? 'Open the URL Vite prints in two tabs. Click the counter in one and watch both update.' : 'Open the URL Vite prints.'}

## Run the production build

\`\`\`sh
${agent} run build
node build
\`\`\`

Open http://localhost:3000. Set the \`PORT\` environment variable to use another port.
\`${agent} run preview\` also starts \`node build\`. \`vite preview\` cannot serve WebSockets.

## Where to edit

- \`src/live/\` holds the server functions. ${example ? 'The page imports `src/live/counter.ts` as `$live/counter`.' : 'Create a file such as `src/live/todos.ts` and import it in a component as `$live/todos`.'}
- \`src/hooks.ws.ts\` decides who may connect. Replace its \`upgrade()\` function before you deploy.
`;
}

/**
 * @param {string} [ua]
 * @returns {'npm' | 'pnpm' | 'yarn' | 'bun'}
 */
export function detectAgent(ua) {
	const agent = ua ?? '';
	if (agent.startsWith('pnpm')) return 'pnpm';
	if (agent.startsWith('yarn')) return 'yarn';
	if (agent.startsWith('bun')) return 'bun';
	return 'npm';
}

/** @param {string} arg */
function unknownOption(arg) {
	const name = arg.split('=', 1)[0];
	return 'Unknown option ' + JSON.stringify(name) + '. Use --template minimal|example|demo or --help (-h).';
}

/**
 * Parse and validate CLI arguments. Returns an object or an error string.
 * Parses in one pass so that flag values (e.g. --template minimal) are consumed
 * and not mistaken for positional args.
 * @param {string[]} argv - arguments (without node/script prefix)
 * @param {{ dirExists?: (name: string) => boolean, interactive?: boolean }} [opts]
 * @returns {{ help: true } | { error: string } | { name?: string, template?: string }}
 */
export function parseArgs(argv, opts) {
	const positional = [];
	let template;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];

		if (arg === '--help' || arg === '-h') {
			return { help: true };
		}

		if (arg === '--template') {
			const next = argv[i + 1];
			if (next === undefined || next.startsWith('-')) {
				if (next === '--help' || next === '-h') return { help: true };
				if (next && next !== '--' && next !== '--template' && !next.startsWith('--template=')) {
					return { error: unknownOption(next) + ' --template requires a value.' };
				}
				return { error: '--template requires a value: minimal, example, or demo.' };
			}
			template = argv[++i];
			if (!VALID_TEMPLATES.includes(template)) {
				return { error: `Unknown template: "${template}". Use minimal, example, or demo.` };
			}
			continue;
		}

		if (arg.startsWith('--template=')) {
			template = arg.slice('--template='.length);
			if (!template) {
				return { error: '--template requires a value: minimal, example, or demo.' };
			}
			if (!VALID_TEMPLATES.includes(template)) {
				return { error: `Unknown template: "${template}". Use minimal, example, or demo.` };
			}
			continue;
		}

		// Some package runners forward their argument separator.
		if (arg === '--') continue;
		if (arg.startsWith('-')) return { error: unknownOption(arg) };

		positional.push(arg);
	}

	const name = positional[0];
	if (name !== undefined) {
		if (!VALID_NAME_RE.test(name)) {
			return { error: `Invalid project name: "${name}". Use only letters, numbers, hyphens, and underscores.` };
		}
		if (opts?.dirExists?.(name)) {
			return { error: `Directory "${name}" already exists.` };
		}
	}

	if (opts?.interactive === false && (!name || !template)) {
		return { error: 'Non-interactive input requires a project name and --template minimal|example|demo. Example: npx svelte-realtime my-app --template example' };
	}

	return { name, template };
}
