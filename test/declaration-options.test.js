import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
import { DECLARATIONS, optionProblem } from '../src/shared/declaration-options.js';
import { guard, live, realtime } from '../src/server.js';
import realtimePlugin from '../src/vite.js';

let serial = 0;
const topic = () => 'options:' + ++serial;
/** How each declaration is written with the given options. */
const declare = {
	'live': (options) => live(() => 1, options),
	'live.stream': (options) => live.stream(topic(), () => [], options),
	'live.channel': (options) => live.channel(topic(), options),
	'live.binary': (options) => live.binary(() => 1, options),
	'live.upload': (options) => live.upload(() => 1, options),
	'live.derived': (options) => live.derived([topic()], () => 1, options),
	'live.aggregate': (options) => live.aggregate(topic(), { n: { init: () => 0, reduce: (n) => n + 1 } }, { topic: topic(), ...options }),
	'live.flag': (options) => live.flag(topic(), false, options),
	'live.cron': (options) => live.cron('* * * * *', topic(), () => 1, options),
	'live.effect': (options) => live.effect([topic()], () => {}, options),
	'live.room': (options) => live.room({ topic: (_ctx, id) => 'room:' + id, init: () => [], ...options }),
	'live.multiplayer': (options) => live.multiplayer({ topic: (_ctx, id) => 'game:' + id, init: () => [], ...options }),
	'live.smooth': (options) => live.smooth({ topic: topic(), initial: {}, apply: (state) => state, ...options }),
	'live.doc': (options) => live.doc({ topic: topic(), guard: () => true, ...options }),
	'live.map': (options) => live.map({ topic: topic(), guard: () => true, ...options }),
	'live.array': (options) => live.array({ topic: topic(), guard: () => true, ...options }),
	'live.webhook': (options) => live.webhook(topic(), { verify: () => ({}), transform: () => null, ...options }),
	'live.webhooks.inbound': (options) => live.webhooks.inbound(topic(), { verify: () => ({}), transform: () => null, ...options }),
	'live.webhooks.outbound': (options) => live.webhooks.outbound([topic()], { url: 'https://example.com/hook', ...options }),
	'guard': (options) => guard(options, () => {}),
	'realtime': (options) => realtime(options)
};

let warned;
beforeEach(() => { warned = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => warned.mockRestore());
const unknown = () => warned.mock.calls.map(([line]) => String(line)).filter(line => line.includes('unknown option'));

/** The option names of every declaration in src/server.d.ts. */
function typedOptions() {
	const file = resolve(import.meta.dirname, '../src/server.d.ts');
	const program = ts.createProgram([file], {
		noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler
	});
	const checker = program.getTypeChecker();
	const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file)));
	const symbol = (name) => exports.find(entry => entry.name === name);
	const typeOf = (kind) => kind.split('.').slice(1).reduce(
		(type, name) => checker.getTypeOfSymbol(type.getProperty(name)), checker.getTypeOfSymbol(symbol(kind.split('.')[0]))
	);
	// These two take a generic config, so its interface is read instead.
	const interfaces = { 'live.room': 'RoomConfig', 'live.multiplayer': 'MultiplayerConfig' };
	return Object.fromEntries(Object.keys(DECLARATIONS).map(kind => {
		if (interfaces[kind]) return [kind, checker.getDeclaredTypeOfSymbol(symbol(interfaces[kind])).getProperties().map(entry => entry.name)];
		const names = new Set();
		for (const signature of typeOf(kind).getCallSignatures()) {
			const parameter = signature.getParameters()[DECLARATIONS[kind].at];
			let type = parameter && checker.getNonNullableType(checker.getTypeOfSymbol(parameter));
			if (type && checker.isArrayType(type)) [type] = checker.getTypeArguments(type);
			for (const member of type?.isUnion() ? type.types : [type]) {
				if (member && !member.getCallSignatures().length) for (const entry of member.getProperties()) names.add(entry.name);
			}
		}
		return [kind, [...names]];
	}));
}

it('knows exactly the options the types have', () => {
	expect(Object.keys(declare).sort()).toEqual(Object.keys(DECLARATIONS).sort());
	const typed = typedOptions();
	for (const [kind, { options }] of Object.entries(DECLARATIONS)) {
		expect(typed[kind].length, kind).toBeGreaterThan(0);
		expect([kind, [...options].sort()]).toEqual([kind, [...typed[kind]].sort()]);
		for (const name of typed[kind]) expect(optionProblem(kind, name)).toBe(null);
	}
}, 30_000);

describe.each(Object.keys(declare))('%s', (kind) => {
	// The same function under two names.
	const label = kind === 'live.webhooks.inbound' ? 'live.webhook' : kind;

	it('refuses a protective option it does not have and names the right form', () => {
		for (const name of ['access', 'filter', 'guard', 'auth', 'authorize', 'validate', 'rateLimit', 'maxSize', 'piiRedact', 'transform', 'authorizeDelivery']) {
			if (DECLARATIONS[kind].options.includes(name)) continue;
			expect(() => declare[kind]({ [name]: () => false }), name).toThrow(TypeError);
			expect(() => declare[kind]({ [name + 's']: () => false }), name + 's').toThrow(TypeError);
			expect(() => declare[kind]({ [name]: () => false }), name).toThrow(`${label}(): unknown option "${name}"; `);
		}
		if (!DECLARATIONS[kind].options.includes('access')) {
			expect(() => declare[kind]({ access: () => false })).toThrow(DECLARATIONS[kind].access);
		}
	});

	it('takes an option set to undefined for absent', () => {
		expect(() => declare[kind]({ guard: undefined, access: undefined, unheardOf: undefined })).not.toThrow();
		expect(unknown()).toEqual([]);
	});

	it('names an unrelated unknown option or refuses it for a guard', () => {
		const name = 'unheardOf' + Object.keys(declare).indexOf(kind);
		if (kind === 'guard') {
			expect(() => declare[kind]({ [name]: 1 })).toThrow(`guard(): unknown option "${name}"; check other conditions with a function`);
			return;
		}
		declare[kind]({ [name]: 1 });
		declare[kind]({ [name]: 2 });
		expect(unknown()).toEqual([`[svelte-realtime] ${label}(): unknown option "${name}" is ignored.`]);
	});
});

it.each([
	['live.stream', 'acces', 'access'], ['live.stream', 'Filter', 'filter'], ['live.stream', 'piiRedect', 'piiRedact'], ['live.stream', 'transfrom', 'transform'],
	['live.room', 'gaurd', 'guard'], ['live.multiplayer', 'gurad', 'guard'], ['live.smooth', 'Guard', 'guard'], ['live.doc', 'guards', 'guard'], ['live.map', 'validator', 'validate'],
	['live.binary', 'maxsize', 'maxSize'], ['live.upload', 'max_size', 'maxSize'],
	['realtime', 'authoriseDelivery', 'authorizeDelivery'], ['realtime', 'tennant', 'tenant'], ['live.webhooks.outbound', 'secrets', 'secret'],
	['guard', 'authentcated', 'authenticated'], ['live.room', 'ownersOnly', 'ownerOnly'], ['live.aggregate', 'privcy', 'privacy'], ['live.stream', 'arg', 'args'],
	['realtime', 'subscribr', 'subscribe'], ['realtime', 'authorizeWireSubscribes', 'authorizeWireSubscribe'], ['realtime', 'maskNotfound', 'maskNotFound'],
	['live.webhooks.outbound', 'validateURL', 'validateUrl'], ['live.webhook', 'verfy', 'verify'], ['live.upload', 'reauthEvry', 'reauthEvery'],
	['live.smooth', 'intrest', 'interest'], ['live.doc', 'maxUpdateByte', 'maxUpdateBytes'], ['live.upload', 'maxConcurentPerUser', 'maxConcurrentPerUser']
])('%s refuses the misspelled %s', (kind, name, known) => {
	expect(() => declare[kind]({ [name]: true })).toThrow(`${kind}(): unknown option "${name}"; did you mean "${known}"?`);
});

it.each([
	['live.stream', 'gaurd', 'a stream is protected by access'], ['live.room', 'acces', 'a room is protected by guard'], ['live', 'gaurd', 'live.scoped(predicate, fn)'],
	['live.derived', 'filer', 'live.scoped(predicate, fn)'], ['live.channel', 'acess', 'export a _guard'], ['live.derived', 'piiRedct', 'set it on live.stream()'],
	['live.doc', 'maxSize', 'maxUpdateBytes and maxDocumentBytes'], ['live.webhook', 'validate', 'check the event in transform'],
	['live.webhook', 'rateLimit', 'limit the endpoint'], ['live.effect', 'filter', 'skip events in the handler'], ['live.effect', 'validate', 'nobody to check'],
	['live.webhooks.outbound', 'filter', 'a topic of their own']
])('%s names the right form for %s', (kind, name, advice) => {
	const refused = () => declare[kind]({ [name]: () => false });
	expect(refused).toThrow(`${kind}(): unknown option "${name}"; `);
	expect(refused).toThrow(advice);
});

it('suggests the nearest name for an option that protects nothing', () => {
	declare['live.stream']({ merg: 'crud' });
	declare['live.room']({ board: true });
	declare['live.smooth']({ transport: 'udp' });
	declare['live.stream']({ 1: 2 });
	expect(unknown()).toEqual([
		'[svelte-realtime] live.stream(): unknown option "merg" is ignored; did you mean "merge"?',
		'[svelte-realtime] live.room(): unknown option "board" is ignored.',
		'[svelte-realtime] live.smooth(): unknown option "transport" is ignored.',
		'[svelte-realtime] live.stream(): unknown option "1" is ignored.'
	]);
});

it('leaves the hooks realtime() returns harmless', () => {
	realtime({ unsubscribe() {}, onSubscribe() {} });
	expect(unknown()).toEqual(['unsubscribe', 'onSubscribe'].map(name => `[svelte-realtime] realtime(): unknown option "${name}" is ignored.`));
	expect(() => realtime({ ...realtime() })).not.toThrow();
});

it('refuses a letter too many in every option that protects', () => {
	const protective = ['privacySecret', 'revocation', 'subscribeBatch', 'maxDocumentBytes', 'maxConcurrentPerSession', 'maxConcurrentPerTenant', 'maxConcurrentTotal', 'maxBufferedBytesPerTenant', 'maxBufferedBytesTotal', 'maxBufferedChunks', 'tenant', 'secret', 'verify', 'interest'];
	for (const name of protective) {
		const kinds = Object.keys(DECLARATIONS).filter(kind => DECLARATIONS[kind].options.includes(name));
		expect(kinds.length, name).toBeGreaterThan(0);
		for (const kind of kinds) expect(optionProblem(kind, name + 'x')).toEqual({ fatal: true, message: `${kind}(): unknown option "${name}x"; did you mean "${name}"?` });
	}
});

it('says nothing about the options a client merges by', () => {
	declare['live.stream']({ merge: 'crud', key: 'id', rowVersion: 'v', prepend: true, max: 10, replay: { size: 5 } });
	declare['live.multiplayer']({ presence: () => ({}), cursors: true, typing: true, reactions: true, owner: true });
	declare['live.flag']({ replay: false });
	expect(unknown()).toEqual([]);
});

it.each(['yes', 1, null, () => true])('guard() refuses %s for authenticated', (value) => {
	expect(() => guard({ authenticated: value }, () => {})).toThrow('guard(): authenticated must be a boolean');
});

it('guard() accepts an empty object and a boolean beside a function', () => {
	for (const options of [{}, { authenticated: false }, { authenticated: undefined }]) expect(typeof guard(options, () => {})).toBe('function');
});

it('guard() refuses an unknown condition in production', async () => {
	const mode = process.env.NODE_ENV;
	process.env.NODE_ENV = 'production';
	vi.resetModules();
	try {
		const { guard: productionGuard } = await import('../src/server.js');
		expect(() => productionGuard({ authenticated: true, role: 'admin' })).toThrow('guard(): unknown option "role"; check other conditions with a function');
		expect(typeof productionGuard({ authenticated: true }, (ctx) => ctx.user.role === 'admin')).toBe('function');
	} finally {
		process.env.NODE_ENV = mode;
		vi.resetModules();
	}
});

it('keeps quiet about harmless names in production and still refuses protective ones', async () => {
	const mode = process.env.NODE_ENV;
	process.env.NODE_ENV = 'production';
	vi.resetModules();
	try {
		const { live } = await import('../src/server.js');
		live.stream(topic(), () => [], { merg: 'crud' });
		expect(unknown()).toEqual([]);
		expect(() => live.stream(topic(), () => [], { guard: () => false })).toThrow('a stream is protected by access');
	} finally {
		process.env.NODE_ENV = mode;
		vi.resetModules();
	}
});

describe('vite build', () => {
	let root;
	beforeEach(() => {
		root = mkdtempSync(join(process.cwd(), '.option-names-'));
		mkdirSync(join(root, 'src/live'), { recursive: true });
		writeFileSync(join(root, 'entry.js'), 'export {};\n');
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));
	const buildWith = (source, file = 'orders.js') => {
		writeFileSync(join(root, 'src/live', file), source);
		return build({
			root, configFile: false, logLevel: 'silent',
			plugins: [realtimePlugin({ typedImports: false, devtools: false })],
			build: { ssr: true, rollupOptions: { input: { index: join(root, 'entry.js') } } }
		});
	};
	const header = "// realtime-allow-public\nimport { guard, live } from 'svelte-realtime/server';\nconst admin = () => false;\n";

	it.each([
		['live.stream("orders", () => [], { guard: admin })', 'live.stream(): unknown option "guard"; a stream is protected by access.'],
		['live.room({ topic: () => "r", init: () => [], access: admin })', 'live.room(): unknown option "access"; a room is protected by guard.'],
		['live.room({ topic: () => "r", init: () => [], gaurd(ctx) { return admin(ctx); } })', 'live.room(): unknown option "gaurd"; did you mean "guard"?'],
		['live(() => 1, { "guard": admin })', 'live(): unknown option "guard"; wrap the handler in live.scoped(predicate, fn)'],
		['live.public(live.stream("orders", () => [], { acces: admin }))', 'live.stream(): unknown option "acces"; did you mean "access"?'],
		['live.webhooks.outbound(["orders"], { url: "https://example.com", secrets: "s" })', 'live.webhooks.outbound(): unknown option "secrets"; did you mean "secret"?']
	])('stops at %s', async (declaration, message) => {
		const error = await buildWith(header + `export const orders = ${declaration};\n`).then(() => null, reason => reason);
		expect(error?.message).toContain(message);
		expect(error.message).toContain('in src/live/orders.js:4');
	});

	it('stops at a misspelled guard() option and at a renamed import in TypeScript', async () => {
		await expect(buildWith(header + 'export const _guard = guard({ authentcated: true }, admin);\nexport const a = live(() => 1);\n'))
			.rejects.toThrow('guard(): unknown option "authentcated"; did you mean "authenticated"?');
		rmSync(join(root, 'src/live/orders.js'));
		await expect(buildWith("import { live as rt } from 'svelte-realtime/server';\nexport const a: unknown = rt.channel('a', { guard: (ctx: any) => false });\n", 'typed.ts'))
			.rejects.toThrow('live.channel(): unknown option "guard"');
	});

	it('stops the build when a guard uses an unknown condition', async () => {
		await expect(buildWith(header + "export const _guard = guard({ authenticated: true, role: 'admin' });\nexport const a = live(() => 1);\n"))
			.rejects.toThrow('guard(): unknown option "role"; check other conditions with a function');
	});

	it.each([
		['{ merge: "crud", guard: admin } as const'], ['({ guard: admin } satisfies object)'], ['<any>{ guard: admin }'], ['({ guard: admin } as any)!']
	])('reads the options of %s', async (options) => {
		await expect(buildWith(header + `export const orders = live.stream('orders', () => [], ${options});\n`, 'typed.ts')).rejects.toThrow('a stream is protected by access');
	});

	it.each([
		['an import from the package root', "import { live } from 'svelte-realtime';\nexport const a = live.stream('a', () => [], { guard: () => false });\n"],
		['a file with decorators', "import { live } from 'svelte-realtime/server';\nconst d = (v) => v;\n@d class A { @d accessor x = 1; }\nexport const a = live.stream('a', () => [], { guard: () => false });\n"],
		['the second argument of guard()', header + 'export const _guard = guard(admin, { authentcated: true });\nexport const a = live(() => 1);\n']
	])('reads %s', async (_, source) => {
		await expect(buildWith(source)).rejects.toThrow(/unknown option "(?:guard|authentcated)"/);
	});

	it('leaves alone what the module itself accepts', async () => {
		await buildWith(header + `const shared = { access: undefined };
export const orders = live.stream('orders', () => [], { ...shared, guard: undefined, filter: void 0, access: admin, unheardOf: 1, 1: 2 });
export const call = live(() => { const live = { stream() {} }; live.stream('x', () => [], { guard: admin }); return 1; });
const other = { stream() {} };
export const page = live(() => other.stream('x', () => [], { guard: admin }));
`);
		rmSync(join(root, 'src/live/orders.js'));
		await buildWith(header + "export const a = live.stream('a', () => [], { guard: undefined as any });\n", 'typed.ts');
	});
});
