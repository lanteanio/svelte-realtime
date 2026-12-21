import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { live, realtime, configureForget, configureWebhooks, createForgetJobStore, resumeForgetJobs, pushHooks, __register, handleRpc, _resetForget, _resetPushRegistry, _resetCrdt, _prepareHmr } from '../src/server.js';
import { _revocationByUserId } from '../src/server/revoke.js';
import { _crdtDecls } from '../src/server/crdt.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { state } from '../src/server/state.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

function reset() {
	_resetForget();
	_resetPushRegistry();
	_resetCrdt();
	_resetTenantResolver();
	_prepareHmr();
	configureWebhooks({ deadLetter: false });
}
beforeEach(reset);
afterEach(reset);

function register() {
	pushHooks.open({ getUserData: () => ({ userId: 'member' }) }, { platform: { authorizeWireSubscribe: () => 'strict' } });
}

function configure(kind) {
	if (kind === 'built-in dead-letter') {
		configureWebhooks({ deadLetter: true });
		return vi.spyOn(state.webhookDeadLetter, 'purgeUser');
	}
	const purgeUser = vi.fn(async () => 0);
	if (kind === 'durable') configureForget({ store: { purgeUser } });
	else configureWebhooks({ deadLetter: { purgeUser } });
	return purgeUser;
}

describe('forget scope with configured tenant-qualified stores', () => {
	it.each(['durable', 'custom dead-letter', 'built-in dead-letter'])('rejects omitted scope before any purge with a %s store', async kind => {
		const purge = configure(kind);
		register();
		for (const options of [undefined, {}, { tenantId: undefined }]) {
			await expect(live.forget('member', options)).rejects.toMatchObject({
				code: 'INVALID_REQUEST', message: expect.stringContaining('tenantId')
			});
			expect(_revocationByUserId.has('member')).toBe(true);
			expect(purge).not.toHaveBeenCalled();
		}
	});

	it.each(['durable', 'custom dead-letter', 'built-in dead-letter'])('accepts explicit null scope with a %s store', async kind => {
		const purge = configure(kind);
		register();
		await expect(live.forget('member', { tenantId: null })).resolves.toMatchObject({
			ok: true, surfaces: { push: 1 }
		});
		expect(_revocationByUserId.has('member')).toBe(false);
		expect(purge.mock.calls).toEqual([kind === 'durable' ? [null, 'member', true] : [null, 'member']]);
	});

	it('retains the durable scope requirement through partial configuration and removes it when cleared', async () => {
		const purge = configure('durable');
		configureForget({ hashKey: 'a'.repeat(32), platform: {} });
		await expect(live.forget('member')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		expect(purge).not.toHaveBeenCalled();
		configureForget({ store: null });
		register();
		await expect(live.forget('member')).resolves.toMatchObject({ surfaces: { push: 1 } });
	});

	it('keeps requiring scope until every configured erasure store is cleared', async () => {
		configure('durable');
		configure('custom dead-letter');
		configureForget(null);
		configureWebhooks({ budget: false });
		await expect(live.forget('member')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		configureWebhooks({ deadLetter: false });
		register();
		await expect(live.forget('member')).resolves.toMatchObject({ surfaces: { push: 1 } });
	});

	it('preserves omitted scope with no stores, including platform and audit-key configuration', async () => {
		register();
		await expect(live.forget('member')).resolves.toMatchObject({ surfaces: { push: 1 } });
		configureForget({ platform: {}, hashKey: 'a'.repeat(32) });
		register();
		await expect(live.forget('member', {})).resolves.toMatchObject({ surfaces: { push: 1 } });
	});
});

describe('forget cascade.crdt under tenancy', () => {
	it('qualifies bare cascade.crdt names to tenantId so drop hits only that tenant\'s replica', async () => {
		realtime({ tenant: (u) => u?.orgId ?? null });
		const loaded = new Set(['@t/acme/notes:42', '@t/globex/notes:42', 'notes:42']);
		const dropped = [];
		_crdtDecls.set('decl-tenant', {
			key: 'decl-tenant',
			authority: {
				drop(name) {
					dropped.push(name);
					return loaded.delete(name);
				}
			}
		});

		const res = await live.forget('alice', { tenantId: 'acme', cascade: { crdt: ['notes:42', 'notes:missing'] } });

		expect(dropped).toEqual(['@t/acme/notes:42', '@t/acme/notes:missing']);
		expect(res.ok).toBe(true);
		expect(res.surfaces.crdtDocs).toBe(1);
		expect(loaded.has('@t/acme/notes:42')).toBe(false);
		expect(loaded.has('@t/globex/notes:42')).toBe(true);
		expect(loaded.has('notes:42')).toBe(true);

		// A second erasure when no replica is loaded in acme reports crdtDocs: 0
		// without touching globex or the unscoped replica.
		const again = await live.forget('alice', { tenantId: 'acme', cascade: { crdt: ['notes:42'] } });
		expect(again.surfaces.crdtDocs).toBe(0);
		expect(loaded.has('@t/globex/notes:42')).toBe(true);
		expect(loaded.has('notes:42')).toBe(true);

		// Explicit null scope drops only the unscoped replica.
		const unscoped = await live.forget('alice', { tenantId: null, cascade: { crdt: ['notes:42'] } });
		expect(unscoped.surfaces.crdtDocs).toBe(1);
		expect(loaded.has('notes:42')).toBe(false);
		expect(loaded.has('@t/globex/notes:42')).toBe(true);
	});

	it('requires a tenant for cascade.crdt names with a reserved prefix', async () => {
		realtime({ tenant: (u) => u?.orgId ?? null });
		const dropped = [];
		_crdtDecls.set('decl-prefix', {
			key: 'decl-prefix',
			authority: { drop(name) { dropped.push(name); return true; } }
		});

		await expect(live.forget('alice', { tenantId: null, cascade: { crdt: ['@t/archived/notes:42'] } }))
			.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		expect(dropped).toEqual([]);
	});

	it('drops a scoped live.doc replica under its full persist key', async () => {
		realtime({ tenant: (u) => u?.orgId ?? null });
		const logicalName = '@t/archived/notes:42';
		const load = vi.fn(() => null);
		const store = vi.fn();
		const doc = live.doc({
			topic: (_ctx, name) => name,
			topicArgs: 1,
			guard: () => ({ read: true, write: true }),
			persist: { load, store },
			persistOnEmpty: false
		});
		__register('ft/doc/__doc/sync', live.public(doc.__docSync), 'ft');
		__register('ft/doc/__doc/update', live.public(doc.__docUpdate), 'ft');

		const platform = mockPlatform();
		const call = async (ws, rpc, args) => {
			const id = 'ft-' + platform.sent.length + '-' + Math.random();
			handleRpc(ws, toArrayBuffer({ rpc, id, args }), platform);
			const end = Date.now() + 2000;
			while (Date.now() < end) {
				const found = platform.sent.find((f) => f.topic === '__rpc' && f.event === id);
				if (found) return found.data;
				await new Promise((r) => setTimeout(r, 5));
			}
			throw new Error('Timed out waiting for ' + rpc);
		};

		const acmeWs = mockWs({ id: 'alice', orgId: 'acme' });
		const globexWs = mockWs({ id: 'bob', orgId: 'globex' });

		expect((await call(acmeWs, 'ft/doc/__doc/sync', [logicalName, [], 1])).ok).toBe(true);
		expect((await call(globexWs, 'ft/doc/__doc/sync', [logicalName, [], 1])).ok).toBe(true);
		expect(load.mock.calls.map(([key]) => key)).toEqual([
			'@t/acme/' + logicalName, '@t/globex/' + logicalName
		]);

		const acmeWrite = new Y.Doc();
		acmeWrite.getMap('body').set('secret', 'alice-pii');
		expect((await call(acmeWs, 'ft/doc/__doc/update', [logicalName, Array.from(Y.encodeStateAsUpdate(acmeWrite))])).ok).toBe(true);
		acmeWrite.destroy();

		const globexWrite = new Y.Doc();
		globexWrite.getMap('body').set('secret', 'bob-data');
		expect((await call(globexWs, 'ft/doc/__doc/update', [logicalName, Array.from(Y.encodeStateAsUpdate(globexWrite))])).ok).toBe(true);
		globexWrite.destroy();

		const res = await live.forget('alice', { tenantId: 'acme', cascade: { crdt: [logicalName] } });
		expect(res.ok).toBe(true);
		expect(res.surfaces.crdtDocs).toBe(1);
		expect(store).not.toHaveBeenCalled();

		// A fresh acme sync sees no forgotten content; globex keeps its replica intact.
		const acmeWs2 = mockWs({ id: 'carol', orgId: 'acme' });
		const acmeAfter = await call(acmeWs2, 'ft/doc/__doc/sync', [logicalName, [], 1]);
		expect(acmeAfter.ok).toBe(true);
		const acmeDoc = new Y.Doc();
		Y.applyUpdate(acmeDoc, Buffer.from(acmeAfter.data.diff, 'base64'));
		expect(acmeDoc.getMap('body').toJSON()).toEqual({});
		acmeDoc.destroy();

		const globexAfter = await call(globexWs, 'ft/doc/__doc/sync', [logicalName, [], 2]);
		expect(globexAfter.ok).toBe(true);
		const globexDoc = new Y.Doc();
		Y.applyUpdate(globexDoc, Buffer.from(globexAfter.data.diff, 'base64'));
		expect(globexDoc.getMap('body').toJSON()).toEqual({ secret: 'bob-data' });
		globexDoc.destroy();
	});

	it('rejects sparse cascade.crdt arrays and array-shaped cascade values', async () => {
		realtime({ tenant: (u) => u?.orgId ?? null });
		const sparse = [];
		sparse[1] = 'notes:42';
		await expect(live.forget('alice', { tenantId: 'acme', cascade: { crdt: new Array(1) } }))
			.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		await expect(live.forget('alice', { tenantId: 'acme', cascade: { crdt: sparse } }))
			.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		await expect(live.forget('alice', { tenantId: 'acme', cascade: ['notes:42'] }))
			.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
	});

	it('snapshots cascade.crdt up front before the caller can change its names', async () => {
		realtime({ tenant: (u) => u?.orgId ?? null });
		const dropped = [];
		_crdtDecls.set('decl-snap', {
			key: 'decl-snap',
			authority: { drop(name) { dropped.push(name); return true; } }
		});
		const crdt = ['notes:42'];
		const pending = live.forget('alice', { tenantId: null, cascade: { crdt } });
		// Mutate the caller's array immediately after calling live.forget, before async steps finish.
		crdt[0] = 'notes:replacement';
		const res = await pending;
		expect(res.ok).toBe(true);
		expect(dropped).toEqual(['notes:42']);
	});

	it('threads bare cascade.crdt to durable purgeUser while qualifying authority.drop and mergePending', async () => {
		realtime({ tenant: (u) => u?.orgId ?? null });
		const purgeUser = vi.fn(async () => 1);
		configureForget({ store: { purgeUser } });
		const dropped = [];
		const mergePending = new Set(['@t/acme/notes:42', '@t/globex/notes:42']);
		_crdtDecls.set('decl-durable', {
			key: 'decl-durable',
			mergePending,
			authority: { drop(name) { dropped.push(name); return name === '@t/acme/notes:42'; } }
		});

		const res = await live.forget('alice', { tenantId: 'acme', cascade: { crdt: ['notes:42'] } });
		expect(res.ok).toBe(true);
		expect(dropped).toEqual(['@t/acme/notes:42']);
		expect(mergePending.has('@t/acme/notes:42')).toBe(false);
		expect(mergePending.has('@t/globex/notes:42')).toBe(true);
		expect(purgeUser).toHaveBeenCalledWith('acme', 'alice', { crdt: ['notes:42'] });
	});


	it.each([
		{ tenantId: 'acme', status: 'completed' },
		{ tenantId: null, status: 'failed' }
	])('handles a stored cascade with a literal prefix for tenant $tenantId', async ({ tenantId, status }) => {
		const jobs = createForgetJobStore();
		const purgeUser = vi.fn(async () => 1);
		configureForget({ jobs, store: { purgeUser } });
		const cascade = { crdt: ['@t/archived/notes:42'] };
		jobs.begin({
			id: 'old-job', runId: 'previous-run', leaseMs: 0,
			tenantId, userId: 'alice', userIdHash: 'old-hash', cascade, shared: ['durable']
		});
		expect(jobs.get({ id: 'old-job' })?.status).toBe('pending');

		const resumed = await resumeForgetJobs({ id: 'old-job' });
		expect(resumed.results).toEqual([{
			id: 'old-job', steps: 'shared', status,
			...(status === 'failed' ? { code: 'INVALID_REQUEST' } : {})
		}]);
		expect(jobs.get({ id: 'old-job' })?.status).toBe(status);
		if (tenantId === null) {
			expect(purgeUser).not.toHaveBeenCalled();
			expect(jobs.get({ id: 'old-job' })?.error?.code).toBe('INVALID_REQUEST');
		} else {
			expect(purgeUser).toHaveBeenCalledExactlyOnceWith(tenantId, 'alice', cascade, {
				signal: expect.any(AbortSignal)
			});
		}
	});

	it('retries only failed tenanted CRDT docs under resumeForgetJobs without double-prefixing or re-dropping succeeded docs', async () => {
		realtime({ tenant: (u) => u?.orgId ?? null });
		configureForget({ jobs: true });
		let failFirst = true;
		const calls = [];
		_crdtDecls.set('decl-retry', {
			key: 'decl-retry',
			authority: {
				drop(name) {
					calls.push(name);
					if (name === '@t/acme/notes:a' && failFirst) {
						failFirst = false;
						throw new Error('transient drop failure');
					}
					return true;
				}
			}
		});

		const crdt = ['notes:a', 'notes:b'];
		const err = await live.forget('alice', { tenantId: 'acme', cascade: { crdt } }).catch((e) => e);
		expect(err).toMatchObject({ code: 'FORGET_INCOMPLETE' });
		expect(typeof err.job).toBe('string');
		expect(calls).toEqual(['@t/acme/notes:a', '@t/acme/notes:b']);

		// Even if caller mutates crdt before retry, local job keeps its snapshot.
		crdt[0] = 'notes:replacement';
		const resumed = await resumeForgetJobs({ id: err.job });
		expect(resumed.completed).toBe(1);
		// Retry drops ONLY the failed doc '@t/acme/notes:a' (no double prefix, no re-drop of notes:b).
		expect(calls).toEqual(['@t/acme/notes:a', '@t/acme/notes:b', '@t/acme/notes:a']);
	});
});
