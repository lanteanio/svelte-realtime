import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	live, __register, _unregisterForTest, _beginHmrReload, _prepareHmr, _restoreHmr, _resetRedactRegistry, _resetTransformRegistry
} from '../src/server.js';
import { _publishTransformedAndRedacted } from '../src/server/ctx.js';
import { _reserveRedactTopic, _resolveRedactor, _resolveTransform } from '../src/server/publish-helpers.js';
import { _declaredRedact } from '../src/server/state.js';
import { _registerReplayTopic, _resetReplayRouting } from '../src/server/replay-routing.js';
import { readNamespace } from '../src/server/topic-namespace.js';

const ID = '5f0c2d0e-5d7c-4f4f-8f2e-aabbccddeeff';
const uuid = value => {
	if (typeof value !== 'string' || !/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)) throw new TypeError('Not an id');
	return value;
};
const load = async () => [];
const redact = row => ({ id: row.id });
const other = row => ({ id: row.id, other: true });
let paths = 0;
const stream = (topic, options) => {
	const path = 'owners/' + ++paths;
	__register(path, live.stream(topic, load, options));
	return path;
};
const secret = (topic, options) => stream(topic, { piiRedact: redact, ...options });
/** What a row looks like after the redactor of `topic`, or 'raw'. */
const sent = topic => {
	const entry = _resolveRedactor(topic);
	return entry === null ? 'raw' : entry.redact({ id: 1, email: 'a@b' });
};
const HIDDEN = { id: 1 };

let warn;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => {
	warn.mockRestore();
	_resetRedactRegistry();
	_resetReplayRouting();
	_resetTransformRegistry();
});

describe('reading the names of a topic function from its source', () => {
	const helper = value => value;
	const forms = factory => readNamespace(factory)?.forms.map(({ texts, whole }) => whole ? texts[0] : texts) ?? null;

	it.each([
		['a concatenation', (_ctx, id) => 'a:' + helper(id).toUpperCase(), [['a:', '']]],
		['a template', (_ctx, id) => `a:${id}`, [['a:', '']]],
		['texts between and behind', (_ctx, id, end) => 'a:' + id + ':b' + ':c:' + end + `:d:${id}:e`, [['a:', ':b:c:', ':d:', ':e']]],
		['arguments side by side', (_ctx, id, end) => `a:${id}${end}:x`, [['a:', ':x']]],
		['joined literals', (_ctx, id) => 'a' + ':' + `b:${id}`, [['a:b:', '']]],
		['a text that a method changes', (_ctx, id) => 'a:' + id + 'X'.toLowerCase() + 'Y'.at(0) + '2' * '3', [['a:', '']]],
		['a constant', () => 'fixed', ['fixed']],
		['a choice', (_ctx, kind, id) => kind === 'admin' ? 'adm:' + id : 'usr:' + id + ':x', [['adm:', ''], ['usr:', ':x']]],
		['several returns', (_ctx, id) => { if (!id) return 'none'; return 'a:' + id; }, ['none', ['a:', '']]],
		['a regular expression', (_ctx, id) => 'a:' + id.replace(/[/'"`]+/g, '-'), [['a:', '']]],
		['a return without a semicolon', new Function('_ctx', 'id', "if (id) return 'a:' + id\nid = 1\nreturn 'b:' + id"), [['a:', ''], ['b:', '']]],
		['a nested function', (_ctx, id) => { const f = () => { return 'zz:'; }; return `a:${f()}${id}`; }, [['a:', '']]],
		['a division of a property with a reserved name', (_ctx, s) => { const r = s.in / s?.out; if (r > 1) return 'b:' + r / 2; return 'a:' + s.new / 2; }, [['b:', ''], ['a:', '']]],
		['a property called function', (_ctx, s) => { const o = { function: s?.function }; if (o) { return 'b:' + s; } return 'a:' + s; }, [['b:', ''], ['a:', '']]]
	])('reads %s', (_name, factory, expected) => { expect(forms(factory)).toEqual(expected); });

	it.each([
		['an operator behind the text', (_ctx, id) => 'a:' + id in {}],
		['a type check behind the text', (_ctx, id) => 'a:' + id instanceof Object],
		['a generator', function* (_ctx, id) { yield id; return 'a:' + id; }],
		['a division that looks like one', (_ctx, id, all) => { const half = (id) / 2; if (all) return id; const part = all / 2; return 'a:' + half + part; }],
		['a division behind a counter', new Function('_ctx', 'id', "let n = 1; if (id) n++ / 2; else return 'b:' + 4 / 1; return 'a:' + id")],
		['a slash that may start a regular expression', (_ctx, id) => { if (id) /'/.test(id); if (id > 1) return id; /'/; return 'a:' + id; }],
		['a division of a variable that can be a keyword', new Function('_ctx', 's', "var of = s; const r = of / 2; if (r) return 'b:' + s / 2; return 'a:' + s")],
		['a text with a sign in front', (_ctx, id) => 'a:' + id + +'2'],
		['a captured prefix', (_ctx, id) => helper + ':' + id],
		['an argument in front', (_ctx, id) => id + ':x'],
		['a fallback behind it', (_ctx, id) => 'a:' + id || 'b'],
		['a comparison', (_ctx, id) => 'a' + id === 'b' ? id : 'a:' + id],
		['one unreadable branch', (_ctx, id) => { if (id > 1) return id; return 'a:' + id; }],
		['a method on the text', (_ctx, id) => `a:${id}`.slice(1)],
		['a text added to a variable', new Function('_ctx', 'id', "let t = 'pre:'; return t += id ? 'a:' + id : 'b:x'")],
		['an escape', (_ctx, id) => 'a:\x41' + id],
		['a bound function', ((_ctx, id) => 'a:' + id).bind(null)]
	])('does not guess at %s', (_name, factory) => { expect(readNamespace(factory)).toBeNull(); });

	it.each([
		['the name itself', (_ctx, id) => { if (!id || id > 9) throw new Error('No'); return 'a:' + id + ':x'; }, false],
		['whole names', (_ctx, id) => id > 9 ? `b:${id}` : `a:${id}/x`, false],
		['an error', (ctx, id) => { if (!ctx.user) throw new Error('Not allowed: sign in'); return 'a:' + id; }, false],
		['an error without a semicolon', new Function('ctx', 'id', "if (!id) { throw new Error('a: b') }\nif (id > 9) throw 'x:y'\nreturn 'a:' + id"), false],
		['a condition', (ctx, id) => { if (!ctx.user.can('chat:read')) return 'a:none'; return 'a:' + id; }, false],
		['a condition that sets a variable', new Function('ctx', 'id', "let end; if (end = ctx.user.admin ? ':all' : '') id += end; return 'a:' + id"), true],
		['a comparison', (_ctx, id) => 'a:' + (id === 'b:c' || 'b:d' !== id ? 'x' : 'y'), false],
		['a case', (_ctx, id) => { switch (id) { case 'b:c': return 'a:x'; } return 'a:' + id; }, false],
		['a question', (_ctx, id) => 'a:' + id.split(':')[0] + `/${id.startsWith('b:')}`, false],
		['a joined list', (_ctx, ...ids) => 'a:' + ids.join(':'), true],
		['a value behind an error', new Function('_ctx', 'id', "if (!id) throw 'x'\nconst end = id > 9 ? ':x' : ''\nreturn 'a:' + id + end"), true],
		['a value without a separator', (_ctx, id) => 'a:' + (id ? 'x' : 'y') + `b:${id ? 'x' : 'y'}`, false],
		['a value of a concatenation', (_ctx, id) => 'a:' + (id ? ':x' : ''), true],
		['a value of a template', (_ctx, id) => `a:${id ? '/x' : ''}`, true],
		['a nested template', (_ctx, id) => `a:${id ? `x:${id}` : ''}`, true],
		['a variable', (_ctx, id) => { let end = ''; if (id > 9) end = ':x'; return 'a:' + end; }, true]
	])('tells whether a text with a separator is in %s', (_name, factory, more) => {
		expect(readNamespace(factory).more).toBe(more);
	});

	it.each([
		['a member', (_ctx, room) => 'a:' + room.org, true],
		['an optional member', (_ctx, id, room) => 'a:' + (room?.org ?? 'x') + id, true],
		['a member in a template', (_ctx, room, id) => `a:${room.org}:${id}`, true],
		['an item', (_ctx, path) => 'a:' + path[0], true],
		['a parameter in parts', (_ctx, id, { org }) => 'a:' + org + id, true],
		['a parameter in parts with a default', (_ctx, [org] = []) => 'a:' + org, true],
		['a variable in parts', (_ctx, room) => { const { org } = room; return 'a:' + org; }, true],
		['a method of a date', (_ctx, day) => 'a:' + day.toISOString(), true],
		['methods of a text and a number', (_ctx, id, n) => 'a:' + id.trim() + n.toFixed(2) + id.length, false],
		['the context', ({ user }, id) => 'a:' + user.id + id, false],
		['rest arguments', (_ctx, ...ids) => 'a:' + ids[0], false],
		['another object with such a member', (ctx, id) => 'a:' + ctx.id.org + id, false]
	])('tells whether a value is taken out of an argument with %s', (_name, factory, apart) => {
		expect(readNamespace(factory).apart).toBe(apart);
	});
});

describe('the redactor of a name nobody here subscribed to', () => {
	const uncovered = () => warn.mock.calls.flat().filter(text => /NO cluster-transient|cannot be read/.test(text));
	it.each([
		['validating', (_ctx, id) => 'a:' + uuid(id), 'a:' + ID],
		['changing case', (_ctx, id) => 'a:' + uuid(id).toUpperCase(), 'a:' + ID.toUpperCase()],
		['branching', (_ctx, kind, id) => kind === 'admin' ? 'adm:' + uuid(id) : 'usr:' + uuid(id), 'adm:' + ID],
		['with an object argument', (_ctx, { id }) => 'a:' + uuid(id), 'a:' + ID],
		['reading its ctx', ctx => 'inbox:' + ctx.user.id, 'inbox:7'],
		['with separators in its argument', (_ctx, path) => 'a:' + path, 'a:acme:general/x']
	])('applies for a function %s', (_name, topic, name) => {
		secret(topic);
		expect(sent(name)).toEqual(HIDDEN);
		expect(sent('@t/acme/' + name)).toEqual(HIDDEN);
		expect(sent('b:' + name)).toBe('raw');
		expect(uncovered()).toEqual([]);
	});

	const path = (...parts) => parts.join(':');
	const topics = { doc: id => 'doc:' + uuid(id), chat: (id, end) => 'chat:' + id + (end ? ':' + end : '') };
	it.each([
		['joined parts', (_ctx, id) => path('chat', id), ['chat:acme:5', 'chat:5'], ['chat:5:typing']],
		['parts joined in the function', (_ctx, id) => ['chat', id].join(':'), ['chat:5', 'chat:acme:5'], ['chat:5:typing']],
		['a captured text', (_ctx, id) => ID + ':' + id, [ID + ':5'], ['5:5']]
	])('reads the texts of %s from a call with placeholders', (_name, topic, own, others) => {
		stream((_ctx, id) => path('chat', id, 'typing'));
		secret(topic);
		for (const name of own) expect(sent(name), name).toEqual(HIDDEN);
		for (const name of others) expect(sent(name), name).toBe('raw');
		expect(uncovered()).toEqual([]);
	});

	it.each([
		['checks its argument', (_ctx, id) => topics.doc(id), ['doc:' + ID], ['doc:5', 'dog:' + ID]],
		['has an optional argument', (_ctx, id, end) => topics.chat(id, end), ['chat:5', 'chat:5:typing'], ['chat', 'dog:5']],
		['takes a list', (_ctx, ...ids) => path('a', ...ids), ['a:1', 'a:1:2'], ['ab:1']],
		['pads its argument', (_ctx, id) => path('user', String(id).padStart(8, '0')), ['user:00000007'], ['user:7']]
	])('recognizes the names of a helper that %s, and says that it may miss some', (_name, topic, own, others) => {
		secret(topic);
		expect(warn).toHaveBeenCalledOnce();
		expect(warn.mock.calls[0][0]).toContain('cannot be read from its topic function');
		for (const name of own) expect(sent(name), name).toEqual(HIDDEN);
		for (const name of others) expect(sent(name), name).toBe('raw');
	});

	it.each([
		['reads its ctx', (ctx, id) => topics.chat(ctx.user.org, id), 'chat:acme:5'],
		['takes an object', (_ctx, { id }) => path('chat', id), 'chat:5'],
		['puts an unset field of the ctx in front', (ctx, id) => ctx.org + ':' + id, 'undefined:5']
	])('says that nothing covers a helper that %s', (_name, topic, name) => {
		secret(topic);
		expect(warn).toHaveBeenCalledOnce();
		expect(warn.mock.calls[0][0]).toContain('NO cluster-transient redaction coverage');
		expect(sent(name)).toBe('raw');
	});

	it('leaves the names of a stream with transformTopic to that selector', () => {
		secret((ctx, id) => topics.chat(ctx.user.org, id), { transform: row => row, transformTopic: name => /^chat:[a-z]+:\d+$/.test(name) });
		expect(warn).not.toHaveBeenCalled();
		expect(_resolveTransform('chat:acme:5').redact({ id: 1, email: 'a@b' })).toEqual(HIDDEN);
		expect(_resolveTransform('chat:acme:x')).toBeNull();
	});

	it('asks a helper once about a name, without recording stacks', () => {
		const limits = [], before = Error.stackTraceLimit;
		const make = id => { limits.push(Error.stackTraceLimit); return topics.doc(id); };
		Error.stackTraceLimit = 7;
		try {
			secret((_ctx, id) => make(id));
			limits.length = 0;
			sent('other:1');
			expect(new Set(limits)).toEqual(new Set([0]));
			expect(limits.length).toBeLessThan(200);
			expect(Error.stackTraceLimit).toBe(7);
			limits.length = 0;
			sent('other:1');
			expect(limits).toEqual([]);
		} finally { Error.stackTraceLimit = before; }
	});

	it('calls no function for a name whose texts settle it', () => {
		const check = vi.fn(uuid);
		secret((_ctx, id) => 'a:' + check(id));
		stream((_ctx, id) => 'a:' + check(id) + ':typing');
		stream((_ctx, id) => 'b:' + check(id));
		sent('a:0');
		check.mockClear();
		expect(sent('a:' + ID)).toEqual(HIDDEN);
		expect(sent('b:' + ID)).toBe('raw');
		expect(check.mock.calls.length).toBeLessThan(3);
	});

	it('sends nothing a topic function publishes while it is asked', () => {
		const platform = { publish: vi.fn(() => true) }, refused = new Set();
		const audit = () => {
			try { _publishTransformedAndRedacted(platform, 'audit', 'asked', {}); } catch (error) { refused.add(error.message); throw error; }
		};
		secret((_ctx, id) => { audit(); return 'a:' + id; });
		secret((_ctx, id) => { audit(); return path('b', id); });
		platform.publish.mockClear();
		sent('a:5');
		sent('b:5');
		expect(platform.publish).not.toHaveBeenCalled();
		expect([...refused]).toEqual([expect.stringContaining('must not publish')]);
	});

	it('leaves no failure of an async helper unhandled', async () => {
		const failed = vi.fn();
		process.on('unhandledRejection', failed);
		try {
			const check = async id => uuid(id);
			secret((_ctx, id) => check(id));
			expect(sent('a:5')).toBe('raw');
			await new Promise(resolve => setImmediate(resolve));
			expect(failed).not.toHaveBeenCalled();
		} finally { process.off('unhandledRejection', failed); }
	});

	it('answers for more names than it keeps, and asks again about the oldest', () => {
		const check = vi.fn(id => { if (!/^[0-9]+x+$/.test(id)) throw new TypeError('Not an id'); return id; });
		const make = id => 'a:' + check(id), name = i => 'a:' + i + 'x'.repeat(480);
		secret((_ctx, id) => make(id));
		for (let i = 0; i < 8000; i++) if (sent(name(i)) === 'raw') throw new Error('Raw at ' + i);
		check.mockClear();
		for (const i of [7999, 3500]) expect(sent(name(i)), i).toEqual(HIDDEN);
		expect(check).not.toHaveBeenCalled();
		expect(sent(name(1000))).toEqual(HIDDEN);
		expect(check).toHaveBeenCalled();
		// A name that is used again stays.
		for (let i = 8000; i < 16000; i++) if (sent(name(i)) === 'raw' || (i % 1000 === 0 && sent(name(7999)) === 'raw')) throw new Error('Raw at ' + i);
		check.mockClear();
		expect(sent(name(7999))).toEqual(HIDDEN);
		expect(check).not.toHaveBeenCalled();
	});

	it('stays quick with more names than it keeps', () => {
		for (const start of 'bcdef') secret((_ctx, id) => start + ':' + id);
		const names = Array.from({ length: 40_000 }, (_, i) => Buffer.from('user:' + i).toString());
		const round = list => { const from = performance.now(); for (const name of list) sent(name); return performance.now() - from; };
		const few = names.slice(0, 10_000);
		round(few);
		const kept = Math.max(round(few), round(few));
		round(names);
		// Forgetting names one by one takes a hundred times as long.
		expect(Math.min(round(names), round(names)) / 4).toBeLessThan(10 * kept + 20);
	});

	it.each([
		['in the function', region => (_ctx, id) => region() + ':' + id],
		['in a helper', region => { const make = id => region() + ':' + id; return (_ctx, id) => make(id); }]
	])('follows a captured variable %s that is set after the declaration', (_name, build) => {
		let region;
		secret(build(() => region));
		expect(uncovered()).toHaveLength(1);
		region = 'eu';
		expect(sent('eu:5')).toEqual(HIDDEN);
		expect(sent('eu:acme:5')).toEqual(HIDDEN);
	});

	it('forgets its answers when another stream is declared', () => {
		secret((_ctx, id) => 'a:' + id);
		expect(sent('a:5:typing')).toEqual(HIDDEN);
		stream((_ctx, id) => 'a:' + id + ':typing');
		expect(sent('a:5:typing')).toBe('raw');
	});

	it('keeps shared and tenant names apart', () => {
		secret((_ctx, id) => 'a:' + id, { scope: 'shared' });
		expect(sent('@s/a:1')).toEqual(HIDDEN);
		expect(sent('a:1')).toBe('raw');
		expect(sent('@t/acme/a:1')).toBe('raw');
		expect(sent('@t/acme/@s/a:1')).toBe('raw');
	});

	it('does not reserve a name its declaration already covers', () => {
		secret((_ctx, id) => 'a:' + uuid(id));
		expect(_reserveRedactTopic('a:' + ID, _resolveRedactor('a:' + ID).redact, null, { tenantId: null, user: null })).toBeNull();
		expect(_reserveRedactTopic('a:' + ID, _resolveRedactor('a:' + ID).redact, () => {}, { tenantId: null, user: null })).toBeTypeOf('function');
		stream((_ctx, id) => 'a:' + id + ':typing');
		expect(_reserveRedactTopic('a:' + ID, _resolveRedactor('a:' + ID).redact, null, { tenantId: null, user: null })).toBeNull();
		expect(_reserveRedactTopic('a:' + ID + ':x', _resolveRedactor('a:' + ID).redact, null, { tenantId: null, user: null })).toBeTypeOf('function');
		expect(_reserveRedactTopic('b:' + ID, redact, null, { tenantId: null, user: null })).toBeTypeOf('function');
	});
});

describe('names several streams can make', () => {
	const shapes = {
		template: (_ctx, id) => 'a:' + id,
		validating: (_ctx, id) => 'a:' + uuid(id),
		branching: (_ctx, id) => 'a:' + (id.length === 36 ? id : 'invalid'),
		contextual: (ctx, id) => (ctx.user, 'a:' + uuid(id))
	};
	const pairs = Object.keys(shapes).flatMap(plain => Object.keys(shapes).flatMap(own => [true, false].map(first => [plain, own, first])));

	it.each(pairs)('redacts beside a %s stream without piiRedact, the %s one declared first: %s', (plain, own, first) => {
		if (first) secret(shapes[own]);
		stream(shapes[plain], { replay: true });
		if (!first) secret(shapes[own]);
		expect(sent('a:' + ID)).toEqual(HIDDEN);
		_registerReplayTopic('a:' + ID);
		expect(sent('a:' + ID)).toEqual(HIDDEN);
	});

	it('leaves a name to the stream or channel that names more of it', () => {
		secret((_ctx, id) => 'a:' + uuid(id));
		stream((_ctx, id) => 'a:' + uuid(id) + ':typing');
		__register('owners/seen', live.channel((_ctx, id) => 'a:seen:' + id));
		expect(sent('a:' + ID + ':typing')).toBe('raw');
		expect(sent('a:seen:' + ID)).toBe('raw');
		expect(sent('a:' + ID)).toEqual(HIDDEN);
		expect(sent('a:' + ID + ':notes')).toEqual(HIDDEN);
	});

	describe('that the piiRedact stream cannot make', () => {
		const cuid = value => {
			if (typeof value !== 'string' || !/^[a-z][a-z0-9]{23}$/.test(value)) throw new TypeError('Not an id');
			return value;
		};
		const C = 'tz4a98xxat96iws9zmbrgj3a';
		const names = { board: id => 'a:' + id, members: id => 'a:' + id + ':members', ownBoard: id => 'a:' + cuid(id), ownMembers: id => 'a:' + cuid(id) + ':members' };

		it.each([
			['concatenations', (_ctx, id) => 'a:' + id + ':members', (_ctx, id) => 'a:' + id, '5'],
			['templates', (_ctx, id) => `a:${id}:members`, (_ctx, id) => `a:${id}`, '5'],
			['helpers', (_ctx, id) => names.members(id), (_ctx, id) => names.board(id), '5'],
			['names of the signed-in user', ctx => 'a:' + ctx.user.id + ':members', ctx => 'a:' + ctx.user.id, '5'],
			['ids that no sample passes for', (_ctx, id) => 'a:' + cuid(id) + ':members', (_ctx, id) => 'a:' + cuid(id), C],
			['an object', (_ctx, { id }) => 'a:' + id + ':members', (_ctx, { id }) => 'a:' + id, '5'],
			['an object on one side', (_ctx, room) => 'a:' + room.id + ':members', (_ctx, id) => 'a:' + id, '5'],
			['an object with such ids', (_ctx, { id }) => 'a:' + cuid(id) + ':members', (_ctx, room) => 'a:' + cuid(room.id), C],
			['helpers with such ids', (_ctx, id) => names.ownMembers(id), (_ctx, id) => names.ownBoard(id), C],
			['user ids that no sample passes for', ctx => 'a:' + cuid(ctx.user.id) + ':members', ctx => 'a:' + cuid(ctx.user.id), C]
		])('belongs to the stream that makes it, with %s', (_name, own, plain, id) => {
			secret(own);
			stream(plain);
			expect(sent('a:' + id)).toBe('raw');
			expect(sent('a:' + id + ':members')).toEqual(HIDDEN);
		});

		it('counts no character for two texts', () => {
			secret((_ctx, id, part) => 'a:' + id + ':b:' + part + ':members');
			expect(sent('a:5:b:members')).toBe('raw');
			expect(sent('a:5:b:6:members')).toEqual(HIDDEN);
			secret((_ctx, id) => 'b:' + id + ':log');
			expect(sent('b:log')).toBe('raw');
		});

		it.each([
			['reads its ctx', ctx => 'a:' + ctx.user.id],
			['takes an object', (_ctx, { id }) => 'a:' + id],
			['chooses between names', (_ctx, id) => id ? 'a:' + id : 'a:all']
		])('leaves the typing channel alone beside a function that %s', (_name, own) => {
			secret(own);
			stream((_ctx, id) => 'a:' + id + ':typing');
			stream((_ctx, id, to) => 'a:' + id + ':to:' + to);
			expect(sent('a:5:typing')).toBe('raw');
			expect(sent('a:5:to:6')).toBe('raw');
			expect(sent('a:5')).toEqual(HIDDEN);
			// Not long enough for both of its texts.
			expect(sent('a:typing')).toEqual(HIDDEN);
		});

		it('compares the names of one form at a time', () => {
			secret(ctx => ctx.user.admin ? 'a:' + ctx.user.id + ':full' : 'a:' + ctx.user.id);
			stream((_ctx, id) => 'a:' + id + ':typing');
			secret((_ctx, id, part) => 'b:' + uuid(id) + ':' + uuid(part));
			stream((_ctx, id) => 'b:' + id + ':typing');
			expect(sent('a:5:typing')).toBe('raw');
			expect(sent('b:5:typing')).toBe('raw');
			for (const name of ['a:5', 'a:5:full', 'b:' + ID + ':' + ID]) expect(sent(name), name).toEqual(HIDDEN);
		});

		it('leaves the typing channel alone when no sample passes for an id', () => {
			secret((_ctx, id) => 'a:' + cuid(id));
			stream((_ctx, id) => 'a:' + cuid(id) + ':typing');
			secret((_ctx, id) => 'b:' + id);
			stream((_ctx, id) => names.ownMembers(id).replace('a:', 'b:'));
			stream((_ctx, id, all) => all ? 'c:' + id + ':all' : 'c:' + id);
			secret((_ctx, id) => 'c:' + id);
			expect(sent('a:' + C + ':typing')).toBe('raw');
			expect(sent('b:' + C + ':members')).toBe('raw');
			expect(sent('c:5:all')).toBe('raw');
			for (const name of ['a:' + C, 'a:' + C + ':x', 'b:' + C, 'c:5']) expect(sent(name), name).toEqual(HIDDEN);
		});

		it('keeps the presence, owner and cursors of a room whole', () => {
			__register('owners/room', live.room({ topic: (_ctx, id) => 'a:' + id, init: load, presence: ctx => ({ name: ctx.user.name }), cursors: true, owner: true }));
			secret((_ctx, id) => 'a:' + id + ':members');
			for (const end of ['', ':presence', ':owner', ':cursors']) expect(sent('a:5' + end), end).toBe('raw');
			secret((_ctx, id) => 'a:' + id);
			for (const end of [':presence', ':owner', ':cursors']) expect(sent('a:5' + end), end).toBe('raw');
			for (const end of ['', ':members', ':else']) expect(sent('a:5' + end), end).toEqual(HIDDEN);
			__register('owners/lobby', live.room({ topic: () => 'b:lobby', init: load, presence: ctx => ({ name: ctx.user.name }) }));
			secret((_ctx, id) => 'b:' + id);
			expect(sent('b:lobby:presence')).toBe('raw');
			expect(sent('b:lobby:else')).toEqual(HIDDEN);
		});
	});

	it('gives nothing away when the piiRedact stream may make the name itself', () => {
		secret((_ctx, id, end) => 'a:' + id + (end ? ':' + end : ''));
		stream((_ctx, id) => 'a:' + id + ':typing');
		expect(sent('a:5:typing')).toEqual(HIDDEN);
		secret((_ctx, id, end) => 'c:' + uuid(id) + (end ? ':' + end : ''));
		stream((_ctx, id) => 'c:' + uuid(id));
		expect(sent('c:' + ID)).toEqual(HIDDEN);
		secret((_ctx, id, end = 'main') => 'd:' + id + ':' + end + ':x');
		stream((_ctx, id) => 'd:' + id + ':typing:x');
		expect(sent('d:5:typing:x')).toEqual(HIDDEN);
		secret((_ctx, id, end = 'main') => 'e:' + id + '-' + end);
		stream((_ctx, id) => 'e:' + id + '-typing');
		expect(sent('e:5-typing')).toEqual(HIDDEN);
		secret((_ctx, id, kind) => 'f:' + id + (kind === 'all' ? '' : ':' + kind));
		stream((_ctx, id) => 'f:' + id);
		expect(sent('f:5')).toEqual(HIDDEN);
		secret((_ctx, id, part) => 'b:' + id + ':' + part);
		stream((_ctx, id) => 'b:' + id + ':typing');
		expect(sent('b:5:typing')).toEqual(HIDDEN);
		// ctx and objects hide the names from calls: one part for each value.
		secret((ctx, id) => 'j:' + ctx.user.org + ':' + id);
		secret((_ctx, { org, id }) => 'k:' + org + ':' + id);
		secret((ctx, org, id) => { if (!ctx.user) throw new Error('No'); return `l:${org}:${id}`; });
		for (const start of ['j:', 'k:', 'l:']) {
			stream((_ctx, id) => start + id + ':typing');
			stream((_ctx, id, part) => start + id + ':' + part + ':typing');
			expect(sent(start + 'acme:typing'), start).toEqual(HIDDEN);
			expect(sent(start + 'acme:5'), start).toEqual(HIDDEN);
			expect(sent(start + 'acme:5:typing'), start).toBe('raw');
		}
		secret((ctx, id) => 'm:' + (ctx.user.admin ? 'a' : 'b') + id);
		stream((_ctx, id) => 'm:a' + id);
		expect(sent('m:a5')).toEqual(HIDDEN);
		secret((ctx, id) => 'n:' + id + (ctx.user.admin ? ':all' : ''));
		stream((_ctx, id) => 'n:' + id + ':all');
		expect(sent('n:5:all')).toEqual(HIDDEN);
		// Calls see only one side of this one.
		secret((ctx, id, all) => all === true ? 'o:' + ctx.user.org + ':' + id : 'o:' + id);
		stream((_ctx, id) => 'o:' + id + ':typing');
		expect(sent('o:acme:typing')).toEqual(HIDDEN);
		// Neither makes a name with a separator in the argument.
		secret((_ctx, id) => 'g:' + id);
		stream((_ctx, id) => 'g:' + uuid(id));
		expect(sent('g:5:x')).toEqual(HIDDEN);
		secret((_ctx, id) => 'h:' + id + ':members');
		stream((_ctx, ...ids) => 'h:' + ids.join(':'));
		expect(sent('h:5:6:members')).toEqual(HIDDEN);
		// An id that another stream makes as well, although this one refuses it.
		secret((_ctx, id) => 'i:' + uuid(id));
		stream(ctx => 'i:' + ctx.user.id);
		expect(sent('i:5')).toEqual(HIDDEN);
	});

	const org = room => room.org, slug = room => room.slug ?? 'main';
	it.each([
		['takes an object and an id', (_ctx, room, id) => 'a:' + room.org + ':' + id],
		['takes an object in parts and an id', (_ctx, { org }, id) => 'a:' + org + ':' + id],
		['takes an id and an optional object', (_ctx, id, opts) => 'a:' + (opts?.org ?? 'x') + ':' + id],
		['takes a list and an id', (_ctx, path, id) => 'a:' + path[0] + ':' + id],
		['passes an object to a helper', (_ctx, room, id) => 'a:' + org(room) + ':' + id],
		['passes an object to a helper with a default', (_ctx, room, id) => 'a:' + slug(room) + ':' + id],
		['renames an object behind an id', (_ctx, id, room) => { const r = room ?? {}; return 'a:' + (r.org ?? 'x') + ':' + id; }],
		['chooses between names from its ctx', ctx => ctx.user.admin ? 'adm:' + ctx.user.org + ':' + ctx.user.id : 'a:' + ctx.user.org + ':' + ctx.user.id]
	])('redacts a name like that of another stream when the function %s, and says so', (_name, own) => {
		secret(own);
		stream((_ctx, id) => 'a:' + id + ':typing');
		expect(sent('a:acme:5')).toEqual(HIDDEN);
		expect(warn).not.toHaveBeenCalled();
		expect(sent('a:acme:typing')).toEqual(HIDDEN);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toMatch(/'a:acme:typing' is redacted .* If it is not one of them, give it another name\.$/);
	});

	it('says that a value with a separator took the name of another stream', () => {
		secret((ctx, id) => { let end = ''; if (ctx.user.admin) end = ':all'; return 'a:' + id + end; });
		stream((_ctx, id) => 'a:' + id + ':typing');
		expect(sent('a:5:typing')).toEqual(HIDDEN);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('takes the redactor that names more, and the later one of equals', () => {
		secret((_ctx, id) => 'a:' + id);
		stream((_ctx, id) => 'a:' + id + ':audit', { piiRedact: other });
		expect(sent('a:5')).toEqual(HIDDEN);
		expect(sent('a:5:audit')).toEqual({ id: 1, other: true });
		stream((_ctx, id) => 'a:' + id, { piiRedact: other });
		expect(sent('a:5')).toEqual({ id: 1, other: true });
		stream((_ctx, id) => 'b:' + id + ':audit', { piiRedact: other });
		secret((_ctx, id, part) => 'b:' + id + ':' + part);
		expect(sent('b:5:audit')).toEqual({ id: 1, other: true });
	});

	it('gives the same answers beside many redacting streams', () => {
		for (const start of 'bcdef') secret((_ctx, id) => start + ':' + id);
		secret((_ctx, id) => 'a:' + id);
		stream((_ctx, id) => 'a:' + id + ':typing');
		for (let i = 0; i < 2; i++) {
			expect(sent('a:5')).toEqual(HIDDEN);
			expect(sent('a:5:typing')).toBe('raw');
			expect(sent('x:5')).toBe('raw');
		}
	});

	it('says once that a name was redacted because of how it starts', () => {
		secret((_ctx, id) => 'a:' + id);
		sent('a:5');
		expect(warn).not.toHaveBeenCalled();
		sent('a:5:presence');
		sent('a:6:presence');
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toMatch(/^\[svelte-realtime\] 'a:5:presence' is redacted by the piiRedact stream .* declare it as a stream or channel of its own, or give it another name\.$/);
		secret(ctx => 'b:' + ctx.user.id);
		secret((_ctx, { id }) => 'c:' + id);
		secret((ctx, id) => 'd:' + id + (ctx.user.admin ? ':all' : ''));
		for (const name of ['b:5', 'c:5', 'd:5', 'd:5:all']) expect(sent(name), name).toEqual(HIDDEN);
		expect(warn).toHaveBeenCalledTimes(1);
	});
});

describe('declaring streams again', () => {
	it('drops the rule of a stream that is replaced or unregistered', () => {
		const path = secret((_ctx, id) => 'a:' + id);
		__register(path, live.stream((_ctx, id) => 'b:' + id, load, { piiRedact: redact }));
		expect(sent('a:1')).toBe('raw');
		expect(sent('b:1')).toEqual(HIDDEN);
		_unregisterForTest(path, 'live');
		expect(sent('b:1')).toBe('raw');
	});

	it('keeps redacting during a reload and drops what it did not declare again', () => {
		const kept = live.stream((_ctx, id) => 'kept:' + id, load, { piiRedact: redact });
		__register('owners/kept', kept);
		__register('owners/gone', live.stream((_ctx, id) => 'gone:' + id, load, { piiRedact: redact }));
		__register('owners/gone-typing', live.channel('gone:typing'));
		const finish = _beginHmrReload();
		_prepareHmr();
		expect(sent('kept:1')).toEqual(HIDDEN);
		expect(sent('gone:1')).toEqual(HIDDEN);
		expect(sent('gone:typing')).toBe('raw');
		__register('owners/kept', kept);
		finish();
		expect(sent('kept:1')).toEqual(HIDDEN);
		expect(sent('gone:1')).toBe('raw');
	});

	it('restores the rules when a reload fails', () => {
		__register('owners/old', live.stream((_ctx, id) => 'old:' + id, load, { piiRedact: redact }));
		const finish = _beginHmrReload();
		const before = _prepareHmr();
		__register('owners/new', live.stream((_ctx, id) => 'new:' + id, load, { piiRedact: redact }));
		_restoreHmr(before);
		finish();
		expect(sent('old:1')).toEqual(HIDDEN);
		expect(sent('new:1')).toBe('raw');
	});

	it('starts empty when the registry is filled again at once', () => {
		secret((_ctx, id) => 'a:' + id);
		_prepareHmr();
		expect(sent('a:1')).toBe('raw');
		expect(_declaredRedact.size).toBe(0);
	});
});
