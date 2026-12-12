import { resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const peers = ['svelte-adapter-uws', 'svelte-adapter-ws', 'svelte-adapter-bunserve'];

// Model separate node_modules trees without installing three transports in
// the test runner. Distinct socket and platform brands expose accidental
// dependency on a different peer, even if its API is otherwise identical.
function checkConsumer(installed, active, register) {
	const root = resolve(import.meta.dirname, 'adapter-consumer').replaceAll('\\', '/');
	const files = new Map();
	for (const name of installed) {
		const base = root + '/node_modules/' + name;
		// In the mixed fixture a richer platform also matches the first one.
		const brand = installed.length > 1 && name === peers[0] ? 'string' : `'${name}'`;
		files.set(base + '/index.d.ts', `
			export interface WebSocket<User> { provider: ${brand}; getUserData(): User }
			export interface Platform {
				provider: ${brand};
				trace: object;
				traceContext: object | null;
				publish(topic: string, event: string, data?: unknown): boolean;
				publishBatched(entries: { topic: string }[], options?: object): void;
				send(ws: WebSocket<unknown>, topic: string, event: string): number;
				request<T>(ws: WebSocket<unknown>, event: string): Promise<T>;
			}`);
		files.set(base + '/client.d.ts', `
			export interface ConnectionRevocation { reason: string }
			export interface WSEvent { event: string }`);
		files.set(base + '/platform-contract.d.ts', `export interface PlatformContract { adapter: '${name}' }`);
		files.set(base + '/plugins/webhooks.d.ts', `
			export interface WebhookAdmission { allow(): boolean }
			export interface RetryBudget { spend(): boolean }
			export interface WebhookBreaker { reset(): void }`);
	}
	const file = root + '/app.mts';
	const name = active ?? installed[0];
	files.set(file, `
		import { realtime, type LiveContext } from 'svelte-realtime/server';
		import { revoked, __events } from 'svelte-realtime/client';
		import { createTestContext } from 'svelte-realtime/testing';
		import type { Platform as Worker } from '${name}';
		${active && installed.length > 1 ? register
			? `declare module 'svelte-realtime/server' { interface Register { adapter: '${name}' } }`
			: 'declare global { namespace App { interface Platform extends Worker {} } }' : ''}
		declare const platform: Worker;
		declare const ctx: LiveContext<{ id: string }>;
		realtime({ platformContract: { adapter: '${name}' } }).init({ platform });
		const id: string = ctx.ws.getUserData().id;
		const sent: number = ctx.platform.send(ctx.ws, 'topic', 'changed');
		const answer: Promise<number> = ctx.platform.request<number>(ctx.ws, 'count');
		createTestContext({ ws: ctx.ws }).publishBatched([{ topic: 'topic' }]);
		revoked.subscribe(value => value?.reason.toUpperCase());
		__events.subscribe(value => value?.event.toUpperCase());
		${active ? `
		const worker: Worker = ctx.platform;
		const provider: '${active}' = ctx.ws.provider;
		` : `
		// @ts-expect-error a build-time choice cannot be inferred from installation order
		const provider: '${name}' = ctx.ws.provider;
		`}
		// @ts-expect-error missing method
		ctx.platform.missing();
		// @ts-expect-error user data stays typed
		const wrong: number = ctx.ws.getUserData().id;
		// @ts-expect-error a plain object is not a connection
		ctx.platform.send({}, 'topic', 'changed');
		// @ts-expect-error event is a string
		__events.subscribe(value => value?.event.toFixed());
		// @ts-expect-error a contract must come from an available provider
		realtime({ platformContract: { adapter: 'unsupported' } });
	`);
	const options = {
		strict: true, noEmit: true, skipLibCheck: false, types: [],
		target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
		moduleResolution: ts.ModuleResolutionKind.NodeNext
	};
	const host = ts.createCompilerHost(options);
	const read = host.readFile;
	host.readFile = path => files.get(path) ?? read(path);
	host.resolveModuleNameLiterals = (imports, importer) => imports.map(({ text }) => {
		const [peer, ...subpath] = text.split('/');
		if (!peers.includes(peer)) return ts.resolveModuleName(text, importer, options, host);
		const resolvedFileName = root + '/node_modules/' + peer + '/' + (subpath.join('/') || 'index') + '.d.ts';
		return { resolvedModule: files.has(resolvedFileName)
			? { resolvedFileName, extension: ts.Extension.Dts, isExternalLibraryImport: true } : undefined };
	});
	const program = ts.createProgram([file], options, host);
	expect(program.getSourceFile(file)).toBeDefined();
	const diagnostics = program.getSourceFiles()
		.filter(source => !source.fileName.includes('/node_modules/'))
		.flatMap(source => [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]);
	expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
}

it.each(peers)('typechecks with only %s installed', name => checkConsumer([name], name), 30000);
it('preserves the shared API when several adapters are installed', () => checkConsumer(peers), 30000);
it('uses App.Platform to distinguish installed adapters', () => checkConsumer(peers, peers[2]), 30000);
it('accepts an explicit provider on Register', () => checkConsumer(peers, peers[1], true), 30000);
