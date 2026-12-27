// @ts-check

const WRAP = 'wrap the handler in live.scoped(predicate, fn) or export a _guard from the module';
const NO_CALLER = 'it runs on the server without a caller, so there is nobody to check';
/** @param {string} filter */
const unattended = filter => ({ filter, validate: NO_CALLER, rateLimit: NO_CALLER, maxSize: NO_CALLER });
const GUARDED = 'is protected by guard';
const DOCUMENT = { at: 0, access: 'a document ' + GUARDED, instead: { maxSize: 'limit a document with maxUpdateBytes and maxDocumentBytes' }, options: ['scope', 'topic', 'topicArgs', 'guard', 'validate', 'maxUpdateBytes', 'maxDocumentBytes', 'maxSamePositionInserts', 'admissionStore', 'persist', 'debounceWait', 'debounceMaxWait', 'snapshotEvery', 'persistOnEmpty', 'gc', 'onError'] };
const INBOUND = { at: 1, access: 'a webhook is protected by verify', instead: { filter: 'return null from transform to ignore an event', validate: 'check the event in transform', rateLimit: 'limit the endpoint that receives the webhook', maxSize: 'limit the body in the endpoint that receives the webhook' }, options: ['scope', 'verify', 'transform'] };

/**
 * The options each declaration knows, the position of its options argument,
 * how it is protected, and advice that fits only here. src/server.d.ts has the same names.
 * @type {Record<string, { at: number, access: string, instead?: Record<string, string>, options: string[] }>}
 */
export const DECLARATIONS = {
	'live': { at: 1, access: WRAP, options: ['timeout', 'perRouteConcurrent'] },
	'live.stream': { at: 2, access: 'a stream is protected by access', options: ['scope', 'pendingDelay', 'alarm', 'merge', 'key', 'rowVersion', 'prepend', 'max', 'replay', 'onSubscribe', 'onUnsubscribe', 'filter', 'access', 'version', 'migrate', 'delta', 'args', 'classOfService', 'transform', 'transformTopic', 'piiRedact', 'coalesceBy', 'volatile', 'staleAfterMs', 'invalidateOn', 'onError', 'timeout', 'perRouteConcurrent'] },
	'live.channel': { at: 1, access: 'export a _guard from the module, or declare a live.stream() with access', options: ['scope', 'merge', 'key', 'max'] },
	'live.binary': { at: 1, access: WRAP, options: ['maxSize', 'timeout', 'perRouteConcurrent'] },
	'live.upload': { at: 1, access: WRAP, options: ['maxSize', 'maxConcurrentPerSession', 'maxConcurrentPerUser', 'maxConcurrentPerTenant', 'maxConcurrentTotal', 'maxBufferedBytesPerTenant', 'maxBufferedBytesTotal', 'maxBufferedChunks', 'reauthEvery', 'chunkTimeoutMs', 'diagnostics', 'timeout'] },
	'live.derived': { at: 2, access: WRAP, options: ['scope', 'merge', 'debounce', 'timeoutMs', 'onSubscribe', 'onUnsubscribe', 'scopeKey', 'replay', 'leaderOnly'] },
	'live.aggregate': { at: 2, access: 'export a _guard from the module', options: ['scope', 'topic', 'snapshot', 'snapshots', 'debounce', 'relayOutput', 'leaderOnly', 'onSubscribe', 'onUnsubscribe', 'windows', 'forget', 'privacy', 'replay'] },
	'live.flag': { at: 2, access: 'export a _guard from the module', options: ['scope', 'replay'] },
	'live.cron': { at: 3, access: NO_CALLER, instead: unattended('return undefined from the handler to publish nothing'), options: ['scope'] },
	'live.effect': { at: 2, access: NO_CALLER, instead: unattended('skip events in the handler'), options: ['scope', 'debounce', 'leaderOnly', 'maxConcurrent', 'maxQueued', 'overflow', 'timeoutMs'] },
	'live.room': { at: 0, access: 'a room ' + GUARDED, options: ['scope', 'topic', 'topicArgs', 'init', 'presence', 'cursors', 'actions', 'guard', 'onJoin', 'onLeave', 'merge', 'key', 'meta', 'enumerable', 'owner', 'ownerOnly', 'onOwnerChange', 'alarm', 'history'] },
	'live.multiplayer': { at: 0, access: 'a multiplayer room ' + GUARDED, options: ['scope', 'topic', 'topicArgs', 'init', 'presence', 'cursors', 'actions', 'guard', 'onJoin', 'onLeave', 'merge', 'key', 'typing', 'locks', 'reactions', 'selections', 'owner', 'ownerOnly', 'onOwnerChange', 'alarm', 'history'] },
	'live.smooth': { at: 0, access: 'a smooth room ' + GUARDED, options: ['scope', 'topic', 'topicArgs', 'apply', 'initial', 'guard', 'onAction', 'encodeBinary', 'onMissing', 'tickMs', 'broadcastHz', 'stagger', 'ackHz', 'noEcho', 'queueCap', 'maxCommandsPerTick', 'snapshot', 'snapshotDebounceMs', 'interest', 'hitTest', 'onTick', 'onEmpty', 'wire'] },
	'live.doc': DOCUMENT,
	'live.map': DOCUMENT,
	'live.array': DOCUMENT,
	'live.webhook': INBOUND,
	'live.webhooks.inbound': INBOUND,
	'live.webhooks.outbound': { at: 1, access: NO_CALLER, instead: unattended('publish the events to send to a topic of their own'), options: ['scope', 'url', 'transform', 'secret', 'previousSecret', 'idempotencyKey', 'retry', 'timeoutMs', 'maxRedirects', 'callbackTimeoutMs', 'urlMode', 'allow', 'nat64Prefix', 'validateUrl', 'resolve', 'pinCacheMs', 'onFailure', 'maxConcurrent', 'maxQueued'] },
	'guard': { at: 0, access: 'pass a function that checks the caller', options: ['authenticated'] },
	'realtime': { at: 0, access: 'export a _guard from each module', options: ['message', 'authorizeDelivery', 'deliveryAuthorizationOptions', 'rpc', 'topicMetadata', 'bus', 'leader', 'upgrade', 'onError', 'tenant', 'subscribe', 'subscribeBatch', 'allowUnscopedTopics', 'admin', 'webhooks', 'revocation', 'protocolVersion', 'maskNotFound', 'privacySecret', 'aggregateGenerationStore', 'authorizeWireSubscribe', 'platformContract'] }
};

const FIELDS = 'set it on live.stream(), or return only the fields every subscriber may see';
/** Where a protective option belongs, or null for how the declaration itself is protected. @type {Record<string, string | null>} */
const PROTECTIVE = {
	access: null, filter: null, guard: null, auth: null, authorize: null,
	validate: 'validate arguments with live.validated(schema, fn), or with args on live.stream()',
	rateLimit: 'limit a handler with live.rateLimit(rule, fn), or all of them with live.rateLimits()',
	maxSize: 'live.binary() and live.upload() take maxSize',
	piiRedact: FIELDS,
	transform: FIELDS,
	authorizeDelivery: 'set it in realtime({ authorizeDelivery })'
};
/** Options that check, hide or limit something where they exist. */
const PROTECTIVE_HERE = new Set([
	...Object.keys(PROTECTIVE), 'args', 'authenticated', 'authorizeWireSubscribe', 'interest', 'maskNotFound', 'ownerOnly', 'privacy', 'privacySecret',
	'reauthEvery', 'revocation', 'secret', 'subscribe', 'subscribeBatch', 'tenant', 'validateUrl', 'verify', 'maxUpdateBytes', 'maxDocumentBytes',
	'maxConcurrentPerSession', 'maxConcurrentPerUser', 'maxConcurrentPerTenant', 'maxConcurrentTotal',
	'maxBufferedBytesPerTenant', 'maxBufferedBytesTotal', 'maxBufferedChunks'
]);

/**
 * Edits between two names. Swapping two neighbouring letters is one edit.
 * @param {string} a @param {string} b
 */
function distance(a, b) {
	/** @type {number[][]} */
	const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
	for (let i = 1; i <= a.length; i++) {
		rows[i] = [i];
		for (let j = 1; j <= b.length; j++) {
			rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
		}
	}
	return rows[a.length][b.length];
}

/**
 * The known name a misspelled one is closest to. Up to five letters allow one edit.
 * @param {string} name @param {string[]} known @param {number} [most] Edits allowed in a longer name.
 */
function nearest(name, known, most = 2) {
	const lower = name.toLowerCase();
	let best;
	let least = Infinity;
	for (const option of known) {
		const edits = distance(lower, option.toLowerCase());
		if (edits <= (option.length > 5 ? most : 1) && edits < least) { best = option; least = edits; }
	}
	return { best, least };
}

/**
 * What is wrong with an option name of a declaration, or null. A protective
 * option that would be ignored is `fatal`, because it leaves the data open.
 * @param {string} kind A key of DECLARATIONS.
 * @param {string} name
 * @returns {{ fatal: boolean, message: string } | null} The message has no `[svelte-realtime]` prefix.
 */
export function optionProblem(kind, name) {
	const { access, instead, options } = DECLARATIONS[kind];
	if (options.includes(name)) return null;
	const start = kind + '(): unknown option ' + JSON.stringify(name);
	const near = nearest(name, options);
	// Hooks that realtime() returns, two edits away from subscribe.
	const hook = kind === 'realtime' && /^(?:un|on)subscribe$/i.test(name);
	const own = nearest(name, options.filter(option => PROTECTIVE_HERE.has(option)));
	if (!hook && own.best && own.least <= near.least) return { fatal: true, message: start + '; did you mean ' + JSON.stringify(own.best) + '?' };
	// Real words such as transport are two edits away from one of these.
	const foreign = nearest(name, Object.keys(PROTECTIVE), 1);
	if (foreign.best && foreign.least <= near.least) return { fatal: true, message: start + '; ' + (instead?.[foreign.best] ?? PROTECTIVE[foreign.best] ?? access) + '.\n  See: https://svti.me/guard' };
	if (kind === 'guard') return { fatal: true, message: start + '; check other conditions with a function, for example guard({ authenticated: true }, (ctx) => ctx.user.isAdmin === true)' };
	return { fatal: false, message: start + ' is ignored' + (near.best && !hook ? '; did you mean ' + JSON.stringify(near.best) + '?' : '.') };
}
