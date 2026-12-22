// @ts-check
//
// Finds the piiRedact or replay stream a published name belongs to in a process
// that never served a subscriber of that name. A piiRedact stream owns every
// name that has the texts its own names have. They are read from the source of its topic
// function, see topic-namespace.js, or from what a helper makes of
// placeholders. Otherwise the function has to make the published name from its
// parts, see topic-inference.js. A stream or channel without piiRedact keeps a
// name that has more of its texts, unless the piiRedact function makes it.
// Replay stores a name that has as many parts as well, or that the function
// makes. Of the streams and channels that make a name, or else of those that
// it only looks like, the one with more of its texts decides.

import { _IS_DEV } from './env.js';
import { topicBase } from './topic-input.js';
import { readNamespace } from './topic-namespace.js';

/** @typedef {{ redact: Function, onError: Function | null, note?: import('./publish-helpers.js').DirectNote | null }} Redaction */
/**
 * @typedef {object} TopicPattern
 * @property {string} pattern
 * @property {string} prefix
 * @property {(topic: string) => boolean} verify
 * @property {(topic: string) => number} [literal] - characters of a matching name the factory supplies itself
 * @property {boolean} [always] - other arguments make no name of another form, as far as calls can tell
 * @property {boolean} [inferred] - recognized from the name alone, see topic-inference.js
 * @property {boolean} [apart] - the calls gave names with a value missing in them
 * @property {boolean} [alike] - goes by the texts alone, so the factory may not make every name
 */

/**
 * @typedef {object} Owner
 * @property {Function} factory
 * @property {boolean} shared
 * @property {Redaction | null | undefined} redaction - undefined when a selector decides it
 * @property {boolean | undefined} replay - the same
 * @property {boolean} readable - the forms come from the source, so there are no others
 * @property {boolean} more - a value can bring a text with a separator of its own into the name
 * @property {boolean} apart - the function takes a value out of an argument, which calls cannot show
 * @property {import('./topic-namespace.js').Form[]} forms
 * @property {() => TopicPattern[]} findPatterns
 * @property {TopicPattern[] | null} patterns - null until asked; empty when nothing tells which names are its own
 * @property {boolean} noted
 * @property {{ turn: number, literal: number }} asked - the last answer of the function, which holds for one question
 */
/**
 * @typedef {{ claiming: Owner[], plain: Owner[], decide: typeof decideRedaction, calls: boolean, unknown: boolean, keepAll: boolean, heads: Uint8Array | null, known: Map<string, Owner | null>, older: Map<string, Owner | null>, kept: number }} Scope
 *   the owners with a policy and those without; `calls`: the texts of some claiming owner are not known; `unknown`: nothing tells which names one of them has; `keepAll`: also keep the names no claiming owner has the texts of; `heads`: marks the first letters of the names of claiming owners, null when they can start with any; `older`: what `known` held before it was full
 */

/** Size of the decided names kept per scope, in characters, with NAME_COST for each entry. Half of it goes at a time. */
const KEPT_MAX = 4_000_000;
const NAME_COST = 100;
const KEPT_LENGTH_MAX = 512;

/** @type {Set<Owner>} */
const owners = new Set();
/** Owners from before a development reload, in force until it ends. @type {Set<Owner> | null} */
let retiring = null;
let redactors = 0;
let replaying = 0;
const REDACTION = 0, REPLAY = 2;
/** One for each policy, and another one behind it for the shared names. Built again after every declaration. @type {(Scope | null)[]} */
const scopes = [null, null, null, null];
/** Whether `_takeUnknownOwners` has to look again. */
let fresh = false;
/** What a value that is missing or an object leaves in a name. */
const UNSET = /\b(?:undefined|null|NaN)\b|\[object /;
/** Whether topic functions are being called to see which one makes a name. */
let asking = false;
/** Counts the questions, each about one name. */
let turn = 0;

/**
 * @param {Function} factory
 * @param {boolean} shared
 * @param {Owner['redaction']} redaction
 * @param {Owner['replay']} replay
 * @param {Owner['findPatterns']} findPatterns
 * @returns {Owner}
 */
export function _createTopicOwner(factory, shared, redaction, replay, findPatterns) {
	const base = topicBase(factory), read = readNamespace(base?.factory ?? factory);
	const forms = read?.forms ?? [];
	if (base) for (const { texts } of forms) texts[texts.length - 1] += base.suffix;
	return { factory, shared, redaction, replay, readable: read !== null, more: read?.more ?? false, apart: read?.apart ?? false, forms, findPatterns, patterns: null, noted: false, asked: { turn: 0, literal: -1 } };
}

function changed() { scopes.fill(null); }

/** @param {Owner} owner */
export function _addTopicOwner(owner) {
	retiring?.delete(owner);
	if (owners.has(owner)) return;
	owners.add(owner);
	if (owner.redaction) redactors++;
	if (owner.replay) { replaying++; fresh = true; }
	changed();
}

/** @param {Owner} owner */
export function _removeTopicOwner(owner) {
	retiring?.delete(owner);
	if (!owners.delete(owner)) return;
	if (owner.redaction) redactors--;
	if (owner.replay) replaying--;
	changed();
}

export function _hasRedactingOwners() { return redactors !== 0; }

/** @internal Tests only. */
export function _clearTopicOwners() { _restoreTopicOwners([]); }

/**
 * Start a development reload. Its owners stay in force while modules load, so
 * nothing is published raw meanwhile, unless the registry is filled again
 * before anything else can run.
 * @param {boolean} asynchronous
 * @returns {Owner[]} the owners to restore when the reload fails
 */
export function _retireTopicOwners(asynchronous) {
	const before = Array.from(owners);
	if (asynchronous) retiring = new Set([...(retiring ?? []), ...before]);
	else for (const owner of before) _removeTopicOwner(owner);
	return before;
}

/** Drop the owners a finished reload did not declare again. */
export function _finishTopicOwners() {
	const left = retiring;
	retiring = null;
	if (left) for (const owner of left) _removeTopicOwner(owner);
}

/** @param {Iterable<Owner>} before */
export function _restoreTopicOwners(before) {
	retiring = null;
	for (const owner of Array.from(owners)) _removeTopicOwner(owner);
	for (const owner of before) _addTopicOwner(owner);
}

/** @param {Owner} owner */
function patternsOf(owner) {
	if (owner.patterns === null) {
		owner.patterns = [];
		try { owner.patterns = owner.findPatterns(); } catch {}
		// A pattern that holds for all arguments shows the texts, unless a
		// captured variable was not set yet.
		const { pattern = '', always } = owner.patterns[0] ?? {};
		if (!owner.readable && always && !UNSET.test(String(pattern))) owner.forms = [{ texts: String(pattern).split(/(?:\{arg\d+\})+/), whole: false }];
		// Calls cannot show the names that depend on ctx or on an object.
		if (owner.readable && (owner.apart || !owner.patterns.some(pattern => pattern.always || (pattern.inferred && !pattern.apart)))) owner.patterns.push(...owner.forms.map(form => patternOf(form, owner.more)));
	}
	return owner.patterns;
}

/** @param {number} policy @param {boolean} shared @returns {Scope} */
function build(policy, shared) {
	/** @type {Scope} */
	const scope = { claiming: [], plain: [], decide: policy === REPLAY ? decideReplay : decideRedaction, calls: false, unknown: false, keepAll: false, heads: null, known: new Map(), older: new Map(), kept: 0 };
	for (const owner of owners) {
		const own = policy === REPLAY ? owner.replay : owner.redaction;
		if (owner.shared !== shared || own === undefined) continue;
		if (!own) { scope.plain.push(owner); continue; }
		scope.claiming.push(owner);
		if (owner.readable) continue;
		if (patternsOf(owner).every(pattern => pattern.apart)) scope.unknown = true;
		if (owner.forms.length === 0) scope.calls = true;
	}
	// What a function shows can be different now that events are published.
	if (policy === REPLAY) fresh = true;
	const starts = scope.claiming.flatMap(owner => owner.forms.map(form => form.texts[0]));
	if (!scope.calls && !starts.includes('')) {
		scope.heads = new Uint8Array(128);
		for (const start of starts) scope.heads[start.charCodeAt(0)] = 1;
	}
	// Finding a kept name takes as long as comparing about four texts.
	scope.keepAll = scope.calls || scope.claiming.length > 4;
	return scope;
}

/** How many characters of `name` are texts of the owner, or -1 when it has not all of them. @param {Owner} owner @param {string} name */
function textIn({ forms }, name) {
	let most = -1;
	for (let i = 0; i < forms.length; i++) most = Math.max(most, fits(forms[i], name));
	return most;
}

/** @param {import('./topic-namespace.js').Form} form @param {string} name */
function fits({ texts, whole }, name) {
	const last = texts.length - 1;
	if (!name.startsWith(texts[0])) return -1;
	if (whole) return name === texts[0] ? name.length : -1;
	const stop = name.length - texts[last].length;
	let at = texts[0].length, length = at + texts[last].length;
	if (stop < at || !name.endsWith(texts[last])) return -1;
	for (let i = 1; i < last; i++) {
		at = name.indexOf(texts[i], at) + texts[i].length;
		if (at < texts[i].length || at > stop) return -1;
		length += texts[i].length;
	}
	return length;
}

const separators = (/** @type {string} */ text) => text.split(/[/:]/).length;

/** As `fits`, with one part without a separator for each value, unless `more`. @param {import('./topic-namespace.js').Form} form @param {boolean} more @param {string} name */
const formed = (form, more, name) => more || separators(name) === separators(form.texts.join('')) ? fits(form, name) : -1;

/** @param {import('./topic-namespace.js').Form} form @param {boolean} more @returns {TopicPattern} */
const patternOf = (form, more) => ({
	pattern: form.texts.join(''), prefix: form.texts[0], alike: true, literal: name => fits(form, name), verify: name => formed(form, more, name) !== -1
});

/** How many characters of `name` the function supplies itself, or -1 when it does not make that name. @param {Owner} owner @param {string} name */
function literalOf(owner, name) {
	if (owner.asked.turn === turn) return owner.asked.literal;
	let most = -1;
	for (const pattern of patternsOf(owner)) {
		if (name.startsWith(pattern.prefix) && pattern.verify(name)) most = Math.max(most, /** @type {Function} */ (pattern.literal)(name));
	}
	owner.asked = { turn, literal: most };
	return most;
}

/**
 * How many characters of `name` are texts of the owner, or -1 when it is
 * neither made like the names of the owner nor made by it.
 * @param {Owner} owner @param {string} name
 */
function shareIn(owner, name) {
	let most = -1;
	if (owner.readable) {
		if (textIn(owner, name) === -1) return -1;
		for (const form of owner.forms) most = Math.max(most, formed(form, owner.more, name));
	}
	return most === -1 ? literalOf(owner, name) : most;
}

/**
 * As `shareIn`. With `calls`, a name the function makes comes before all that only look alike.
 * @param {Owner} owner @param {string} name @param {boolean} calls
 */
function rankIn(owner, name, calls) {
	const share = shareIn(owner, name);
	return calls && share !== -1 && literalOf(owner, name) !== -1 ? name.length + share : share;
}

/** @param {Scope} scope @param {string} name @param {boolean} shared @returns {Owner | null} */
function decideReplay({ claiming, plain }, name, shared) {
	// Most names belong to no replay stream, and asking the others takes calls.
	if (claiming.every(owner => shareIn(owner, name) === -1)) return null;
	const rivals = plain.filter(owner => shareIn(owner, name) !== -1);
	let winner = null, best = -1;
	for (const owner of claiming) {
		const rank = rankIn(owner, name, rivals.length !== 0);
		if (rank > best) { best = rank; winner = owner; }
	}
	if (winner === null || rivals.some(owner => rankIn(owner, name, true) > best)) return null;
	if (redactors === 0) return winner;
	const secrets = scopes[shared ? REDACTION + 1 : REDACTION] ??= build(REDACTION, shared);
	const refused = secrets.known.get(name) === null || secrets.older.get(name) === null;
	if (!refused && !secrets.unknown) return winner;
	// Rows that are sent raw must not be stored when a helper of a piiRedact
	// stream refused the name before and makes it now, or when nothing tells the
	// names of such a stream and the replay functions refuse this one.
	const raw = decideRedaction(secrets, name) === null ? secrets.unknown && claiming.every(owner => literalOf(owner, name) === -1) : refused;
	return raw ? null : winner;
}

/** @param {Scope} scope @param {string} name @returns {Owner | null} */
function decideRedaction({ claiming, plain }, name) {
	const able = claiming.filter(owner => textIn(owner, name) !== -1 || (!owner.readable && literalOf(owner, name) !== -1));
	if (able.length === 0) return null;
	let other = -1;
	for (const owner of plain) other = Math.max(other, (owner.readable ? textIn : literalOf)(owner, name));
	// A name the function makes comes before one that only looks alike.
	let winner = able[0], best = -1;
	for (const owner of able) {
		const literal = literalOf(owner, name), rank = literal === -1 ? textIn(owner, name) : name.length + literal;
		if (rank >= best) { best = rank; winner = owner; }
	}
	if (other > best) return null;
	if (_IS_DEV) note(winner, name, other);
	return winner;
}

/**
 * Call topic functions to see what they make. A publish inside of one would go
 * out for a name nobody asked for, so it throws.
 * @template T @param {() => T} run @returns {T}
 */
function ask(run) {
	// Recording the stack takes most of the time of an error nobody sees.
	const limit = Error.stackTraceLimit;
	try { Error.stackTraceLimit = 0; } catch {}
	asking = true;
	turn++;
	try { return run(); }
	finally {
		asking = false;
		try { Error.stackTraceLimit = limit; } catch {}
	}
}

/** @param {number} policy @param {string} name @param {boolean} shared @returns {Owner | null} */
function find(policy, name, shared) {
	if (asking) throw new Error('[svelte-realtime] A topic function must not publish');
	const at = shared ? policy + 1 : policy, scope = scopes[at] ?? (scopes[at] = ask(() => build(policy, shared)));
	const { heads, claiming, calls, keepAll, known } = scope;
	// Most names of other streams start with another letter.
	if (heads !== null && heads[name.charCodeAt(0)] === 0) return null;
	const settled = known.size === 0 ? undefined : known.get(name);
	if (settled !== undefined) return settled;
	if (!calls) {
		let i = 0;
		while (i < claiming.length && textIn(claiming[i], name) === -1) i++;
		// With more names than fit, keeping them costs more than comparing again.
		if (i === claiming.length) return keepAll && scope.older.size === 0 ? keep(scope, name, null) : null;
	}
	return settle(scope, name, shared);
}

/** Apart from `find`, whose usual answers need no closure. @param {Scope} scope @param {string} name @param {boolean} shared */
function settle(scope, name, shared) {
	const before = scope.older.get(name);
	return keep(scope, name, before === undefined ? ask(() => scope.decide(scope, name, shared)) : before);
}

/** @param {Scope} scope @param {string} name @param {Owner | null} owner */
function keep(scope, name, owner) {
	if (name.length > KEPT_LENGTH_MAX) return owner;
	scope.kept += name.length + NAME_COST;
	if (scope.kept > KEPT_MAX / 2) {
		scope.older = scope.known;
		scope.known = new Map();
		scope.kept = name.length + NAME_COST;
	}
	scope.known.set(name, owner);
	return owner;
}

/**
 * The redaction of the stream a name belongs to, or null.
 * @param {string} name - without its tenant or shared prefix
 * @param {boolean} shared
 */
export function _ownerRedaction(name, shared) {
	return redactors === 0 ? null : find(REDACTION, name, shared)?.redaction ?? null;
}

/**
 * Whether every publish to a name resolves to this redactor without a local
 * subscriber, so the name needs no reservation of its own. A name that only
 * looks alike could go to a stream declared later.
 * @param {string} name @param {boolean} shared @param {Function} redact @param {Function | null} onError
 */
export function _ownerCovers(name, shared, redact, onError) {
	const owner = redactors === 0 ? null : find(REDACTION, name, shared);
	return owner !== null && owner.redaction?.redact === redact && owner.redaction.onError === onError && ask(() => literalOf(owner, name)) !== -1;
}

/**
 * Whether the events of a name belong in the replay buffer.
 * @param {string} name - without its tenant or shared prefix
 * @param {boolean} shared
 */
export function _ownerReplays(name, shared) { return replaying !== 0 && find(REPLAY, name, shared) !== null; }

/**
 * The topic functions of replay streams whose names only a subscriber can tell.
 * @returns {Function[] | null} null when nothing changed since the last call
 */
export function _takeUnknownOwners() {
	if (!fresh) return null;
	fresh = false;
	return Array.from(owners).filter(owner => owner.replay && !owner.readable && !ask(() => patternsOf({ ...owner })).some(({ always, inferred }) => always || inferred)).map(({ factory }) => factory);
}

/**
 * How published names can be told to belong to this stream: by their texts,
 * only by the names its function makes, or not at all.
 * @param {Owner} owner
 * @returns {'texts' | 'calls' | null}
 */
export function _ownerCoverage(owner) {
	if (owner.readable) return 'texts';
	// Asked at the declaration. A captured variable may still be set before the
	// first publish, so the owner itself does not keep these answers.
	const now = { ...owner };
	if (ask(() => patternsOf(now)).length === 0) return null;
	return now.forms.length !== 0 ? 'texts' : 'calls';
}

/** @param {Owner} owner @param {string} name @param {number} other - how much of it another stream names */
function note(owner, name, other) {
	const claimed = other > textIn(owner, name);
	if (owner.noted || (claimed ? patternsOf(owner).some(({ prefix, verify, alike }) => !alike && name.startsWith(prefix) && verify(name)) : literalOf(owner, name) !== -1)) return;
	owner.noted = true;
	console.warn(
		"[svelte-realtime] '" + name + "' is redacted by the piiRedact stream with the topic " + String(owner.factory).replace(/\s+/g, ' ').slice(0, 80) +
		', because it starts like the topics of that stream. If it is not one of them, ' + (claimed ? '' : 'declare it as a stream or channel of its own, or ') + 'give it another name.'
	);
}
