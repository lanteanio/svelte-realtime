import { afterEach, expect, it } from 'vitest';
import ts from 'typescript';
import { resolve } from 'node:path';
import { live, __registerCron, _clearCron, _tickCron, setCronPlatform } from '../src/server.js';
import { mockPlatform } from './helpers/mock-platform.js';

const file = resolve(import.meta.dirname, 'cron-context-consumer.ts').replaceAll('\\', '/');

function compile(source) {
	const options = {
		noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext
	};
	const host = ts.createCompilerHost(options);
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (name, ...args) => name === file
		? ts.createSourceFile(name, source, options.target, true)
		: getSourceFile(name, ...args);
	const program = ts.createProgram([file], options, host);
	return { program, errors: ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')) };
}

afterEach(() => _clearCron());

it('types what a cron handler can call', () => {
	const { errors } = compile(`
import { live } from '../src/server.js';
export const stats = live.cron('* * * * *', 'stats', async (ctx) => {
	for (const org of ['acme', 'globex']) ctx.tenant(org).publish('stats', 'set', { at: ctx.now() });
	const tenant: string | null = ctx.tenantId;
	if (ctx.skip('stats', 1000) || ctx.shed('background')) return;
	ctx.batch([{ topic: 'a', event: 'set', data: tenant }]);
	ctx.publishBatched([{ topic: 'a', event: 'set', data: ctx.random.uuid() }]);
	const done: Promise<number> = ctx.batch(async (inner) => { inner.tenant('acme').publish('a', 'set', inner.hlc()); return 1; });
	await fetch('https://example.com', { signal: ctx.abortSignal });
	// @ts-expect-error a job has no user
	ctx.user;
	return done;
});
`);
	expect(errors).toEqual([]);
}, 30000);

it('declares every member of the runtime context that a job can use', async () => {
	let ctx;
	__registerCron('jobs/context', live.cron('* * * * *', 'stats', (c) => { ctx = c; }));
	setCronPlatform(mockPlatform());
	await _tickCron();
	await expect.poll(() => ctx).toBeDefined();

	const { program, errors } = compile(`import type { CronContext } from '../src/server.js';\nexport let ctx: CronContext;\n`);
	expect(errors).toEqual([]);
	const checker = program.getTypeChecker();
	const source = program.getSourceFile(file);
	const [symbol] = checker.getExportsOfModule(checker.getSymbolAtLocation(source));
	const declared = checker.getPropertiesOfType(checker.getTypeOfSymbolAtLocation(symbol, source)).map((p) => p.name);

	// Without a connection, a page, a room or a re-run these are null or only throw.
	const unusable = ['user', 'ws', 'cursor', 'connectionId', 'rerun', 'compensate', 'setAlarm', 'getAlarm', 'deleteAlarm'];
	const members = [...Object.keys(ctx), ...Object.keys(Object.getOwnPropertyDescriptors(Object.getPrototypeOf(ctx)))]
		.filter((name) => !name.startsWith('_') && name !== 'constructor');
	expect([...declared].sort()).toEqual(members.filter((name) => !unusable.includes(name)).sort());
	expect(ctx.tenantId).toBeNull();
}, 30000);
