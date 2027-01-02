// Operator guidance for docs/errors.md. Build-time only: nothing in src imports
// this module, so the guidance adds no bytes to the runtime or the client.
//
// The generator fails until every runtime code and every failure event the
// runtime emits has an entry here, and refuses entries for codes or events the
// runtime no longer emits. Fields are plain ASCII prose.

import { ALARM_STORE_MIN_EXTENSIONS_VERSION, REALTIME_ERROR_IDS, realtimeErrorDefinition } from '../src/error-registry.js';

/** @typedef {{ cause: string, consequence: string, automaticRecovery: string, nextAction: string }} Guidance */

/** @type {Readonly<Record<string, Readonly<Guidance>>>} */
export const CODE_GUIDANCE = Object.freeze({
	ALARM_CAPACITY: Object.freeze({
		cause: 'A `ctx.setAlarm(at)` call needs a new alarm slot while this process already holds its limit of 100,000 pending or reserved alarms. Rescheduling a room that already has an alarm does not count against the limit.',
		consequence: 'The promise returned by `ctx.setAlarm` rejects with an ALARM_CAPACITY LiveError. No new alarm is scheduled, and alarms that were already acknowledged stay in place.',
		automaticRecovery: 'None. The refused schedule is not retried.',
		nextAction: 'Await `ctx.setAlarm` and handle the rejection. Delete alarms for rooms that no longer need them, or spread rooms over more instances, then schedule again.'
	}),
	CANCELLED: Object.freeze({
		cause: 'The client called `cancel()` on an upload handle or aborted its signal, or the server received the client\'s cancel frame for an upload that is still running.',
		consequence: 'On the client, the upload promise rejects with RpcError CANCELLED. On the server, the handler\'s upload iterator and signal abort with a CANCELLED LiveError, and buffered chunks are dropped.',
		automaticRecovery: 'None. A cancelled upload stream cannot be resumed.',
		nextAction: 'Treat it as a deliberate stop. Release any partial state in the handler when its signal aborts. To send the data again, start a new upload.'
	}),
	CONNECTION_CLOSED: Object.freeze({
		cause: 'The client connection closed for good: an explicit close, a terminal close code, a failed auth preflight, or no reconnect attempts left. On the server, the socket closed while a subscribe, document sync or smooth sync was still running, or while an RPC handler ran: `ctx.abortSignal` then fires with this code as its reason.',
		consequence: 'Pending and new RPCs, uploads, `loadMore()` calls and stream subscribes reject with RpcError CONNECTION_CLOSED. Streams keep their data but switch to the error state. Server syncs throw a LiveError and release what they held.',
		automaticRecovery: 'None. Nothing reconnects after the connection closes for good, and `configure({ url, auth })` is ignored from then on.',
		nextAction: 'Show the user that the connection is offline. Find out why it closed (auth, close code, retry budget), fix that, then call the adapter `connect()` explicitly to open a new connection.'
	}),
	DISCONNECTED: Object.freeze({
		cause: 'The socket dropped or was replaced while a request was in flight, or a request outlived its timeout by a margin that points to device sleep. On the server, the client socket closed during an upload.',
		consequence: 'Sent RPCs and uploads reject with RpcError DISCONNECTED. A stream shows the error. On the server, the upload handler\'s iterator and signal abort with a DISCONNECTED LiveError, and no reply is sent.',
		automaticRecovery: 'The adapter reconnects, streams subscribe again with backoff, and unsent calls keep waiting. Offline-queue replays stay queued. Other RPCs and uploads are not retried.',
		nextAction: 'Retry calls that are safe to repeat, ideally with an idempotency key, or enable the offline queue. Start uploads again from the beginning. Check the network or proxy if this happens often.'
	}),
	DOCUMENT_TOO_LARGE: Object.freeze({
		cause: 'A CRDT update would grow retained or pending state beyond maxDocumentBytes, or a persisted snapshot exceeds that document limit.',
		consequence: 'The authority refuses the bytes and leaves accepted state intact. RPC callers receive DOCUMENT_TOO_LARGE. A mounted writer receives the refusal in lastRefusal.',
		automaticRecovery: 'The mounted writer reloads accepted state with a fresh local replica. A persisted snapshot must fit before a new mount can sync.',
		nextAction: 'Reduce the document size or set a suitable maxDocumentBytes for the declaration. Check the persisted snapshot when a cold load fails.'
	}),
	FLOW_BACKPRESSURE: Object.freeze({
		cause: 'An upload chunk arrives larger than the receive credit the server granted, so the client sent more than the flow-control window allows.',
		consequence: 'The server aborts the upload and answers FLOW_BACKPRESSURE; the handler\'s iterator and signal abort with the same code, so the upload does not complete.',
		automaticRecovery: 'None. The aborted upload stream cannot be resumed.',
		nextAction: 'Use the shipped client, which waits for credit before sending. A custom or outdated client must follow the credit-mode framing in docs/upload-wire.md, then start a new upload.'
	}),
	FORBIDDEN: Object.freeze({
		cause: 'An authenticated caller fails an access check: a guard, `live.access` predicate, stream filter, subscribe hook, document or smooth read gate, or an owner-only room action. It also covers revoked stream access, a changed derived scope, and room membership being erased. By default, `maskNotFound` gives the same denial for an unknown path or a stream called as an RPC.',
		consequence: 'The RPC or stream rejects with RpcError FORBIDDEN, and server code receives a LiveError. The stream\'s `error` store is set and the subscription is released. Anonymous callers get UNAUTHENTICATED instead.',
		automaticRecovery: 'None. A denied stream or call is not retried.',
		nextAction: 'Check the path and subscribe to streams instead of calling them as RPCs. Look for the `rpc.path.not-found` warning in development for unknown paths. Use `realtime({ maskNotFound: false })` only when revealing path existence is safe. Check the caller\'s permissions and the access rule. After a scope or access change, subscribe again. A message ending in `subscribe denied: RATE_LIMITED` means the adapter rate-limited the topic subscribe; retry later.'
	}),
	FORGET_CANCELLED: Object.freeze({
		cause: '`abandonForgetJob(id)` gave up an erasure job while a run of `live.forget` or `resumeForgetJobs()` was working on it, on this process or another one.',
		consequence: 'The run starts no further step, its pending store calls are abandoned (the durable `purgeUser` sees its `signal` fire), and it rejects with a FORGET_CANCELLED LiveError carrying the job reference in its non-enumerable `job` property. The job ends `abandoned`, and the process that abandoned it drops the in-memory steps it owed for it. Steps that finished stay erased. A run that had already finished every step completes instead, unless the store had already marked the job abandoned (a resume swept it while the run stalled, or its failure landed on the cancelled job): then the run ends with FORGET_CANCELLED although it finished every step, and `onForget` does not run. Calling `live.forget` again is optional and harmless.',
		automaticRecovery: 'None. An abandoned job never runs again.',
		nextAction: 'Nothing, if giving the erasure up was intended. To erase the user after all, call `live.forget` again; it records a new job.'
	}),
	FORGET_INCOMPLETE: Object.freeze({
		cause: '`live.forget(userId)` tried every erasure surface, but at least one in-memory or named-document cleanup failed. With a job store, a run also ends with it when another run took its job over after this process stalled past its lease; that run finishes the shared steps.',
		consequence: '`live.forget` rejects with a FORGET_INCOMPLETE LiveError, a `forget.incomplete` event names the failed surfaces, and `onForget` does not run. The surfaces that succeeded stay erased.',
		automaticRecovery: 'Without a job store, none. With one, this process keeps the failed in-memory steps under the reference in the `job` property of the error and retries them by itself, and a failed shared step is recorded on the job. After a takeover this run recorded nothing on the job: the run holding the lease finishes the shared steps and records the outcome, so calling again is optional.',
		nextAction: 'Find the failing surface from the `forget.incomplete` event, fix it, and call `live.forget` again with the same arguments, or `resumeForgetJobs()` with a job store. It is safe to repeat.'
	}),
	FORGET_JOB_FAILED: Object.freeze({
		cause: 'The erasure job store wired with `configureForget({ jobs })` throws or rejects when `live.forget` records the job before erasing, or when `listForgetJobs` or `resumeForgetJobs` reads it. A call that does not answer within the optional `configureForget({ timeoutMs })` counts as failed. The in-memory store also refuses a new job while it holds its `max` jobs and every one of them is pending or failed.',
		consequence: 'From `live.forget` nothing was erased: the job is recorded before any surface is touched, so the call rejects with a FORGET_JOB_FAILED LiveError carrying the job reference in its non-enumerable `job` property. A listing or resume rejects without running anything.',
		automaticRecovery: 'None. The erasure does not start without its job record.',
		nextAction: 'Fix the job store (connectivity, permissions, schema), or for a full in-memory store finish or abandon its open jobs with `resumeForgetJobs()` or `abandonForgetJob(id)`, then call `live.forget` again.'
	}),
	FORGET_STORE_FAILED: Object.freeze({
		cause: 'The durable erasure store wired with `configureForget({ store })` threw from `purgeUser` during `live.forget(userId)`, or did not answer within the optional `configureForget({ timeoutMs })`.',
		consequence: '`live.forget` rejects with a FORGET_STORE_FAILED LiveError and the erasure is incomplete. Owner successions the store already committed are still announced, and a `forget.incomplete` event names the durable surface.',
		automaticRecovery: 'None. The durable purge is not retried by itself. With a job store the job is recorded as failed under the reference in the `job` property of the error.',
		nextAction: 'Fix the store (connectivity, permissions, schema), then call `live.forget` again, or `resumeForgetJobs()` with a job store. A repeat call only reprocesses the rooms that failed.'
	}),
	IDEMPOTENCY_CAPACITY: Object.freeze({
		cause: 'A `live.idempotent` call brings a new key while the default in-process store is at a limit. Either the store is full for it (10,000 entries overall, 1,000 per tenant, the reserves kept for small holders, or the 1,000-slot cron and alarm pools), or the caller holds its whole share (a tenth of its tenant share per identity, anonymous connection or server-side bucket, or a tenth of the alarm pool per tenant) and has nothing of its own to give up: only running keys, results for `keyFrom` keys, or a bucket shared by callers that cannot be told apart.',
		consequence: 'The call rejects with an IDEMPOTENCY_CAPACITY LiveError (RpcError on the client) and the handler does not run. Every cached result stays and can still be returned. A refusal at the caller\'s own share says so and carries `retryAfter`, the milliseconds until the earliest of its results can expire, counting a running call as committed now, and none while a call on a key of its own still runs, since that one can be replaced once it finishes. A hint can be as long as the TTL. A caller holding its whole share with a result for a client envelope key replaces its own oldest one instead of being refused.',
		automaticRecovery: 'Offline-queue replays pause and retry after `retryAfter`, at least one second, or without one after a backoff that doubles from one second. Once a call would hold the queue past 30 seconds in all it is set aside, reported through `onReplayError` but kept queued with its stored row until then, and replay moves on to the calls behind it; a call whose wait would outlast its retention is dropped as STALE instead. Other callers are not retried, and slots free up as entries expire.',
		nextAction: 'For a full store, retry with the same key and payload after a short backoff. For a refusal at the caller\'s own share, retry after `retryAfter` or not at all, and keep fewer results per caller: a shorter TTL, client envelope keys instead of a per-user `keyFrom`, or a durable idempotency store.'
	}),
	IDEMPOTENCY_COMMIT_UNKNOWN: Object.freeze({
		cause: 'The handler wrapped by `live.idempotent` finished successfully, but the store\'s `commit` threw, so the runtime cannot tell whether the result was recorded.',
		consequence: 'The call rejects with an IDEMPOTENCY_COMMIT_UNKNOWN LiveError carrying the store error as its cause. The handler\'s side effect may already have happened, and the slot is left for the store to resolve.',
		automaticRecovery: 'Renewals stop. A durable claim expires one claim time (`acquireTtl`, 60 seconds by default) after acquisition or its last successful renewal. A retry after expiry runs the handler again unless the commit landed.',
		nextAction: 'Check whether the effect happened before you retry. Investigate the store failure. A retry with the same key returns the cached result if the commit actually landed. Allow for database delays and event-loop pauses in `acquireTtl`. For stores without renewal, set it above the longest call.'
	}),
	IDEMPOTENCY_RESULT_NOT_KEPT: Object.freeze({
		cause: 'A call repeats an idempotency key whose handler already ran, and the store could not keep the answer of that run: it was larger than the store\'s `maxResultBytes` or has no JSON form, such as a BigInt.',
		consequence: 'The call rejects with an IDEMPOTENCY_RESULT_NOT_KEPT LiveError (RpcError on the client). The handler does not run again. Only the first call was given the answer, and one without a JSON form cannot be sent to a browser either.',
		automaticRecovery: 'None. The key answers this way until its entry expires.',
		nextAction: 'Read the result from your own data instead of the retry. Return a smaller answer from the handler, such as an id or a count, or raise `maxResultBytes` of the store.'
	}),
	IDEMPOTENCY_IN_PROGRESS: Object.freeze({
		cause: 'A call arrives with an idempotency key that a durable store still lists as pending for an earlier request, and that request does not finish within five seconds of polling.',
		consequence: 'The call rejects with an IDEMPOTENCY_IN_PROGRESS LiveError (RpcError on the client). The original request keeps running and is not cancelled.',
		automaticRecovery: 'Offline-queue replays pause and try again after a backoff that doubles from one second; once a call would hold the queue past 30 seconds in all it is set aside, reported through `onReplayError` but kept queued, and the calls behind it replay. Other callers are not retried.',
		nextAction: 'Retry with the same key and payload after a short backoff. If it keeps happening, look for slow handlers or pending entries that never clear in the store.'
	}),
	IDEMPOTENCY_KEY_EXPIRED: Object.freeze({
		cause: 'A client repeats a call because the first answer was lost, mostly from its offline queue, and the server has no result for the key although there may have been one. The first send is longer ago than the server keeps results (the `ttlSeconds` of `live.idempotent`). Or the default in-process store is not the one that saw it: the server restarted, the call reached another one, or the store had to replace or erase results since. Also when the caller is signed in as somebody else now, or the call goes by another name.',
		consequence: 'The call rejects with an IDEMPOTENCY_KEY_EXPIRED LiveError (RpcError on the client) and the handler does not run again. The first call may have run or not. A queued edit is dropped and given to `onReplayError`.',
		automaticRecovery: 'None. The key answers this way from now on.',
		nextAction: 'Look the effect up in your own data, and make the call again with a new key if it is missing. To avoid the case, pass a durable `store` and leave out `ttlSeconds`: calls from an offline queue are then remembered for as long as the queue can repeat them, up to seven days.'
	}),
	IDEMPOTENCY_KEY_REUSED: Object.freeze({
		cause: 'An idempotency key that already has a cached result arrives with request arguments whose fingerprint differs from the original call.',
		consequence: 'The call rejects with an IDEMPOTENCY_KEY_REUSED LiveError (RpcError on the client). The handler does not run, and the earlier cached result is not returned.',
		automaticRecovery: 'None.',
		nextAction: 'Use a new idempotency key for each distinct request, and resend exactly the same payload when you retry one. Check any `keyFrom` function for keys that collide.'
	}),
	INTERNAL_ERROR: Object.freeze({
		cause: 'An RPC, binary RPC or upload handler throws something that is not a LiveError, or a document load or unexpected adapter-plugin import fails. Also when a server capability is missing or misconfigured: the adapter lacks the CRDT or smooth plugin or a required feature, the `platform.smooth` coordinator does not meet the contract its `ownershipVersion` declares (an unknown version, a missing lease method, or a lease answer outside the contract), or `live.tenant(...).publish` ran before the server platform was wired.',
		consequence: 'The client receives RpcError INTERNAL_ERROR with the message \'Internal server error\'. The original error is hidden from the client, passed to `onError` and reported in an operational event. A missing capability is named in the message instead, and the document or smooth topic does not attach.',
		automaticRecovery: 'None for a handler. A failed plugin load is attempted again on the next call, and after a lease answer outside the contract the coordinator\'s next valid answer is used as usual. Version and wiring errors persist until the deployment changes.',
		nextAction: 'Correlate the operational event and `onError` log by request ID and path. For a document load or plugin failure, inspect the server error cause and fix the storage backend or deployment. Throw a LiveError with a specific code for application failures the client is expected to handle. For a missing capability, upgrade svelte-adapter-uws to the version named in the message, fix the coordinator as the message says, or publish only after the realtime server is wired. Inside handlers, use `ctx.tenant(id).publish`.'
	}),
	INVALID_ARG: Object.freeze({
		cause: '`ctx.skip(key, ms)` received a key that is not a string, or `ctx.skip`, `ctx.publishThrottled` or `ctx.publishDebounced` received an `ms` value that no timer can hold: not a number, negative or above 2147483647. `ctx.skip` also refuses 0.',
		consequence: 'The call throws an INVALID_ARG LiveError, which fails the current handler unless it catches the error.',
		automaticRecovery: 'None.',
		nextAction: 'Pass a number of milliseconds up to 2147483647, and a string key to `ctx.skip`.'
	}),
	INVALID_EVENT: Object.freeze({
		cause: 'A publish receives an event name that is not a string or that holds a quote, a backslash, a control character or an unpaired surrogate, because no frame can carry it.',
		consequence: 'The publish throws an INVALID_EVENT LiveError and nothing is broadcast.',
		automaticRecovery: 'None.',
		nextAction: 'Pass a valid event name string. When the event name comes from external input, validate it before the publish or catch the error in the handler.'
	}),
	INVALID_REQUEST: Object.freeze({
		cause: 'A request is malformed or uses an API the wrong way: a bad path, args that are not an array, an oversized batch, a reserved topic, a stream that is called instead of subscribed, args that cannot be encoded, or bad `live.forget`, `persistKey` or `idempotencyKey` arguments.',
		consequence: 'The call is refused before the handler runs. The client receives RpcError INVALID_REQUEST, and server APIs throw a LiveError. Uploads with a bad header, an out-of-order chunk or an invalid server credit are aborted.',
		automaticRecovery: 'None, except that an upload sent to a server without receiver credits is sent once more in the older framing.',
		nextAction: 'Fix the call according to the message. Keep batches within the limit, pass JSON-encodable arrays as args, subscribe to streams, and avoid reserved topic prefixes. Do not resend the same request unchanged.'
	}),
	INVALID_TOPIC: Object.freeze({
		cause: 'A ctx publish helper or `tenant.publish()` receives a topic that starts with \'__\', which is reserved for the framework, or a connection without a tenant publishes to a topic with the tenant prefix. A publish also refuses a topic that is not a string or that holds a quote, a backslash, a control character or an unpaired surrogate, because no frame can carry it. A `live.room` or `live.multiplayer` refuses a room whose topic ends in `:presence`, `:owner`, `:cursors` or `:reactions`, because that topic is a stream of another room.',
		consequence: 'The publish throws an INVALID_TOPIC LiveError and nothing is broadcast. A refused room answers its streams and actions with INVALID_TOPIC; nothing is subscribed and no action runs.',
		automaticRecovery: 'None.',
		nextAction: 'Rename the topic. When part of the name comes from a client, check that part before the publish, or catch the error in the handler. For an intentional cross-tenant publish, use `ctx.tenant(id).publish(...)`. Use `platform.publish(...)` only for deliberate system channels. For a room, put the id elsewhere in the topic, as in `board:<id>:room`.'
	}),
	INVALID_USER_ID: Object.freeze({
		cause: '`ctx.signal(userId, ...)` received a value that is not a non-empty string of at most 256 characters, or that contains a control character, double quote or backslash.',
		consequence: 'The signal is not published, and the caller receives an INVALID_USER_ID LiveError whose message carries the stable ID REALTIME-ERR-INVALID-USER-ID.',
		automaticRecovery: 'None. Malformed identity input is not retried.',
		nextAction: 'Pass the canonical validated user ID that `enableSignals()` uses. Do not retry with the same malformed value.'
	}),
	LOAD_MORE_ERROR: Object.freeze({
		cause: 'A stream\'s `loadMore()` request fails with an error that is not an RpcError.',
		consequence: 'The `loadMore()` promise rejects with RpcError LOAD_MORE_ERROR. Rows already loaded stay in place, and the stream can request the next page again.',
		automaticRecovery: 'None. The failed page is not requested again automatically.',
		nextAction: 'Catch the rejection and call `loadMore()` again when the user retries. If it keeps happening, check the server-side pagination handler.'
	}),
	LOCK_CLEARED: Object.freeze({
		cause: 'The default in-process lock was reset through `_resetLock()` while callers were still waiting to acquire it.',
		consequence: 'Every queued `live.lock` caller rejects with a LOCK_CLEARED LiveError without running its handler. A handler that already holds the lock keeps running.',
		automaticRecovery: 'None.',
		nextAction: 'Use `_resetLock()` only for test isolation, between tests and never while requests are in flight. In application code, retry the call if it is safe to repeat.'
	}),
	LOCK_EXECUTION_TIMEOUT: Object.freeze({
		cause: 'A `live.lock` handler configured with `maxExecutionMs` runs past that deadline.',
		consequence: 'The caller rejects with a LOCK_EXECUTION_TIMEOUT LiveError and `ctx.lockSignal` is aborted. The lock stays held until the handler actually finishes, so waiters behind it keep waiting.',
		automaticRecovery: 'None. The handler is signalled but not killed.',
		nextAction: 'Make the handler watch `ctx.lockSignal` and stop when it aborts. Speed up the work, or raise `maxExecutionMs` if the deadline is too tight. Check whether the effect happened before retrying.'
	}),
	LOCK_QUEUE_FULL: Object.freeze({
		cause: 'A `live.lock` key already has `maxWaitersPerKey` callers queued (1,000 by default) when another caller arrives.',
		consequence: 'The new caller rejects with a LOCK_QUEUE_FULL LiveError and its handler does not run. Callers already queued keep their place.',
		automaticRecovery: 'None.',
		nextAction: 'Retry with backoff. Reduce contention on hot keys, shorten the time the lock is held, or set `maxWaitMs` so waiters give up sooner.'
	}),
	LOCK_TIMEOUT: Object.freeze({
		cause: 'The caller exceeded the `live.lock` wait limit. When `maxWaitMs` is omitted, the custom lock sets the policy. `createDistributedLock` defaults to five seconds.',
		consequence: 'The waiting handler never runs. The client receives LOCK_TIMEOUT when the lock reports LOCK_TIMEOUT or LOCK_ACQUIRE_TIMEOUT. For distributed timeouts, the key stays on the server and `params.maxWaitMs` carries the configured bound only when supplied to `live.lock`. Otherwise the message reports the elapsed wait.',
		automaticRecovery: 'None. The holder continues. The default lock serves waiters in FIFO order. The distributed lock retries acquisition with jitter.',
		nextAction: 'Find out why the lock is held so long, or raise `maxWaitMs`. Retry the call after a delay and watch the lock wait-timeout metric.'
	}),
	NOT_FOUND: Object.freeze({
		cause: 'An RPC, stream, binary or upload names a path with no registered live function, a server-side direct call names an unknown function, or `live.push` finds no active connection for the target userId or sessionId.',
		consequence: 'The client gets an error reply that becomes an RpcError, or the server caller gets a LiveError. With `realtime({ maskNotFound })` the wire reply becomes UNAUTHENTICATED or FORBIDDEN instead.',
		automaticRecovery: 'None. Unknown-path calls are counted in metrics under one bounded label and are not retried.',
		nextAction: 'Check that the client bundle and server deploy the same live modules and exports. For `live.push`, retry once the user reconnects, or use `live.notify` for best-effort delivery.'
	}),
	OFFLINE_CLEARED: Object.freeze({
		cause: '`clearOffline()` is called for the active offline namespace while queued or replaying mutations are still waiting to settle.',
		consequence: 'Every outstanding queued mutation promise in that namespace rejects with an OFFLINE_CLEARED RpcError. Its stored rows are deleted and the queue starts empty.',
		automaticRecovery: 'None. Cleared mutations are never sent.',
		nextAction: 'Expected during logout or data erasure. Stop accepting edits and await `clearOffline()` before switching accounts. Treat the rejections as intentional, not as failures to report.'
	}),
	OFFLINE_CLEAR_FAILED: Object.freeze({
		cause: '`clearOffline()` cannot fully erase the stored offline queue or checkpoint, because a storage operation fails or rows still remain after deletion.',
		consequence: 'The promise from `clearOffline()` rejects with an OFFLINE_CLEAR_FAILED RpcError with the storage error as `cause`. Waiting callers are still rejected, but stored data may remain on the device.',
		automaticRecovery: 'None. The erasure is not retried automatically.',
		nextAction: 'Inspect `cause` and the browser storage state, then call `clearOffline()` again. Do not report erasure as complete until it resolves.'
	}),
	OFFLINE_OUTCOME_UNKNOWN: Object.freeze({
		cause: 'A stored call disappeared before replay and the tab that queued it received no outcome. Storage may have been cleared or another tab may have sent the call.',
		consequence: 'The original caller rejects. The server may already have applied the mutation.',
		automaticRecovery: 'None. Sending a second time could repeat a write.',
		nextAction: 'Read the authoritative state before retrying. Use the same idempotency key if the handler supports it.'
	}),
	OFFLINE_STORE_FAILED: Object.freeze({
		cause: 'The offline queue could neither update nor delete the stored copy of a call, for example because the disk is full. Sent now, the call would be sent again by the next page, which finds that copy.',
		consequence: 'The call is not sent. It stays queued and stored, and `onReplayError` reports it. Calls without a stored copy go ahead.',
		automaticRecovery: 'The queue tries again after a backoff that doubles from one second up to five minutes, and after every reconnect, until the retention or `maxAge` of the call ends. Then it is dropped as `STALE`.',
		nextAction: 'Tell the visitor that the device has no room left. `offlinePersistence()` shows `degraded`. In a custom store, check why `put` and `delete` fail.'
	}),
	OFFLINE_SCOPE_CHANGED: Object.freeze({
		cause: '`configure({ offline })` changes the persistence store or `persistKey`, or rebuilds a scope whose stored queue could not be read, while mutations are queued.',
		consequence: 'Every outstanding mutation promise in the previous scope rejects with an OFFLINE_SCOPE_CHANGED RpcError. Rows already stored stay under their own key and are not deleted.',
		automaticRecovery: 'None for the rejected callers. Stored rows are restored only if that same store and `persistKey` are configured again.',
		nextAction: 'Settle or clear the queue before switching identity or storage. Treat these rejections as expected during an account or storage switch.'
	}),
	OVERLOADED: Object.freeze({
		cause: 'An RPC, binary call or stream subscribe finds its connection, its route or the worker at its concurrency limit (`realtime({ rpc })`, default 32, 256 and 1024 calls) while the shared admission queue (default 256, at most 32 calls of one connection) is full, disabled, or held it past its deadline; the client already has `rpc.maxPending` calls (default 256) awaiting a response; a new subscribe to a stream with `classOfService` is shed under a matching `live.admission()` pressure rule; the connection of a stream subscribe has no room for its rows; the pending-upload aggregate byte cap is exceeded while uploads wait for authorization; unread upload bytes would pass the endpoint\x27s `maxBufferedBytesPerTenant` (default 256 MiB) or `maxBufferedBytesTotal` (default 1 GiB) limit; or a `live.effect` or outbound webhook receives a publish while it is at its `maxConcurrent` and `maxQueued` limits.',
		consequence: 'A refused call never runs: its RpcError carries `reason` (`concurrency_limit` or `queue_full`) and `scope` (`connection`, `route`, `global`, or `client` for the client cap), and a refused fire-and-forget call is dropped without a reply. A refused stream subscribe runs no loader, except when only its rows did not fit into the connection; its RpcError has the `reason` `shed` or `topic_limit` when that was the cause, and it shows on the stream once the next question is more than 4 seconds away. A new upload is refused, or a pending or running one fails, before its handler completes. Existing subscribers are unaffected. An effect skips the call for that publish; a webhook does not send that event and reports it to `onFailure`, without a dead-letter record.',
		automaticRecovery: 'None for refused calls or uploads; a refused call is not retried, except by the offline queue. A refused stream asks again while its view is open, at most every 15 to 30 seconds, but not at the exact-topic limit. There, failed reservations release capacity. Admitted names stay until worker restart or transfer to a matching topic family. An effect or webhook takes new publishes again as soon as its queue has room.',
		nextAction: 'For a refused call, retry after a short backoff only if the call is safe to repeat, and read `svelte_realtime_rpc_inflight`, `svelte_realtime_rpc_queued` and `svelte_realtime_rpc_overloaded_total` to find the route that holds the permits; fix its slow dependency or bound it with `perRouteConcurrent` before raising a limit. Investigate the pressure source (`platform.pressure.reason`) or upload volume, and check the admission class rules. If the resolved stream topic limit is reached, use a literal topic namespace and single-segment arguments so replay and redaction can route by the declaration pattern, declare a shared namespace in `topicMetadata.families` on every publisher, or size the allowances in `realtime({ topicMetadata })`. Backoff cannot reclaim already admitted exact names. For an effect or webhook, find why its calls are slow, then raise `maxConcurrent` or `maxQueued` only if the work can keep up.'
	}),
	MALFORMED_UPDATE: Object.freeze({
		cause: 'The CRDT authority could not decode a document update or persisted snapshot.',
		consequence: 'The authority keeps accepted state and refuses the bytes. RPC callers receive MALFORMED_UPDATE.',
		automaticRecovery: 'The mounted writer discards the refused replica and reloads accepted state. A damaged stored document stays closed: the view asks again after `resync()` or a reconnect.',
		nextAction: 'Check the document producer or restore a valid snapshot when a cold load fails.'
	}),
	PAYLOAD_TOO_LARGE: Object.freeze({
		cause: 'Binary RPC headers or upload arguments exceed 65535 bytes or leave no room in the frame, a binary payload exceeds `live.binary` `maxSize` (default 10 MiB), or upload bytes exceed `maxSize` or the pending-phase cap.',
		consequence: 'Client-side checks reject with an RpcError and nothing is sent. Server-side checks abort the call or upload before the handler completes and reply with PAYLOAD_TOO_LARGE.',
		automaticRecovery: 'None. An aborted upload stream cannot be resumed.',
		nextAction: 'Shrink the arguments or payload, or split it. Raise `maxSize` only deliberately, then start a new call or upload.'
	}),
	PROTOCOL_MISMATCH: Object.freeze({
		cause: 'The server has a `protocolVersion` range policy with `onMismatch: \'reject\'`, and the connection advertises a version outside the range, omits it, or changes it mid-connection.',
		consequence: 'RPC, batch and binary calls are refused before application code with an RpcError carrying `protocol` detail. Untyped custom envelopes are dropped. A one-time notice sets `health` to `incompatible`.',
		automaticRecovery: 'None. The incompatible state is sticky for the connection and session.',
		nextAction: 'Reload the client to get a bundle inside the supported range. Operators should keep `minimum` and `current` covering deployed bundles, using `notify` while rolling out.'
	}),
	QUEUE_FULL: Object.freeze({
		cause: 'Queuing an offline mutation pushes the offline queue past `offline.maxQueue` (default 100), so the oldest queued mutation is evicted.',
		consequence: 'The evicted mutation is never sent. Its promise rejects with a QUEUE_FULL RpcError and `offline.onReplayError` is notified with the dropped call.',
		automaticRecovery: 'None. The dropped mutation is not re-queued.',
		nextAction: 'Raise `offline.maxQueue` if long offline periods are expected, coalesce repeated edits, and handle `onReplayError` to tell the user what was lost.'
	}),
	RATE_LIMITED: Object.freeze({
		cause: 'A `live.rateLimit` or registry `rateLimits` bucket is exhausted, the limiter reaches its cap on tracked identities, a smooth client re-syncs more often than its per-identity window allows, or a connection reaches the CRDT document mount limit (128 mounts per document or 1,024 per connection).',
		consequence: 'For rate limiters, the call is refused before the handler runs and client and direct-call errors carry `retryAfter` in milliseconds when supplied. For the CRDT document mount limit, the refusal runs inside document sync after the guard and leaves existing mounts intact without acquiring a new slot.',
		automaticRecovery: 'None for calls. Rate-limit buckets refill as their window passes; CRDT document mount capacity frees only when mounts close or the socket disconnects. Refused calls are not retried. A refused stream asks again after `retryAfter` while its view is open.',
		nextAction: 'Wait for `retryAfter` before retrying when present, or close unused document stores when the document mount limit is reached. If legitimate traffic is refused, tune points and window, raise `maxBuckets` in `live.rateLimits()` when the message names too many identities, or look for clients calling or mounting in a loop.'
	}),
	ROOT_TYPES_LIMIT_EXCEEDED: Object.freeze({
		cause: 'A CRDT update or persisted snapshot would exceed the adapter authority\'s distinct root-type limit (default 1,024 root types per document), typically from creating one named root map or array per row.',
		consequence: 'The authority refuses the bytes and leaves accepted state intact. RPC callers receive ROOT_TYPES_LIMIT_EXCEEDED with `limit` and `actual` in `params`. A mounted writer receives the refusal in `lastRefusal`.',
		automaticRecovery: 'The mounted writer discards the refused local replica and reloads accepted state. A persisted snapshot above the limit cannot open until reduced within the limit.',
		nextAction: 'Store rows inside one shared root map keyed by id (for example `doc.map(\'rows\').set(id, row)`) instead of creating a separate root container per row.'
	}),
	SERVICE_UNAVAILABLE: Object.freeze({
		cause: 'A function wrapped with `live.breaker` is called while its circuit breaker is open and no `fallback` is configured.',
		consequence: 'The call throws a SERVICE_UNAVAILABLE LiveError without running the wrapped function, and the client receives an RpcError. A `breaker.open` operational event is emitted once per open period.',
		automaticRecovery: 'None for calls; they pass again once the breaker itself closes on its own reset schedule. A refused stream asks again while its view is open.',
		nextAction: 'Check the dependency named in the `breaker.open` event. Consider a `fallback` for degraded responses, and retry after a delay.'
	}),
	SOURCE_ERROR: Object.freeze({
		cause: 'The upload source fails while being read on the client, for example a Blob read error or a ReadableStream that errors, with no server response yet.',
		consequence: 'The upload handle rejects with a SOURCE_ERROR RpcError carrying the original error message. A cancel frame is sent so the server discards the partial upload.',
		automaticRecovery: 'None. The upload is not retried.',
		nextAction: 'Check the file or stream source the app passed in, then start a new upload. Show the user that the file could not be read.'
	}),
	STALE: Object.freeze({
		cause: 'During offline replay a queued mutation is older than `offline.maxAge` or its retention, is told by an idempotency refusal to wait past them, is refused by `beforeReplay` or the `replay` function, or has arguments that cannot be serialized.',
		consequence: 'The mutation is dropped without being sent. Its promise rejects with a STALE RpcError, sometimes with a `cause`, and `offline.onReplayError` is notified.',
		automaticRecovery: 'None. Dropped mutations are not re-queued.',
		nextAction: 'Check `maxAge`, retention, `beforeReplay` and `replay` logic. Make `beforeReplay` synchronous and non-throwing, and surface dropped edits to the user via `onReplayError`.'
	}),
	STREAM_ERROR: Object.freeze({
		cause: 'A stream subscribe fails with an error that is not already an RpcError, or `attach()` sees the stream fail with no recorded error.',
		consequence: 'The stream store enters its error state with a STREAM_ERROR RpcError. Any pending `attach()` rejects with it and later `attach()` calls reject immediately.',
		automaticRecovery: 'The stream subscribes again after the next reconnect while it still has subscribers. Otherwise nothing retries.',
		nextAction: 'Inspect the error message and server logs for the subscribe. Fix the cause, then `detach()` and `attach()` or resubscribe.'
	}),
	TENANT_GUARD_REQUIRED: Object.freeze({
		cause: 'A tenant resolver is configured, and a stream, document or smooth subscribe of a tenant-scoped connection reached the adapter without passing the `subscribe` / `subscribeBatch` hooks from `realtime()`: either hooks.ws exports its own subscribe hook (or none), or the socket already held a pre-existing membership on that topic admitted outside the `realtime()` hooks (such as an overriding hook or direct `ws.subscribe`).',
		consequence: 'The subscribe is refused before its loader runs and holds no membership, so no frame of the topic reaches the connection. Every tenant-scoped subscribe fails the same way until the hooks are exported. The server warns once with the fix.',
		automaticRecovery: 'None. The configuration stays wrong until the server restarts with the hooks exported.',
		nextAction: 'Export `subscribe` and `subscribeBatch` from the `realtime()` result in src/hooks.ws.js. Pass your own gate as `realtime({ subscribe, subscribeBatch })`; it then receives the logical topic and `ctx.tenantId`.'
	}),
	TIMEOUT: Object.freeze({
		cause: 'No reply arrives within the timeout for an RPC, batch, binary RPC, stream subscribe, `loadMore` or upload (default 30s via `configure({ timeout })`), or the connection reads so slowly (`maxBackpressure`) that the server can no longer keep the reply for it. On the server, a `live.push` recipient does not answer within `timeoutMs`, `live.effect` calls stay pending past the `timeoutMs` of the effect (default 30000), or an RPC handler runs past its deadline (the route `timeout`, else `realtime({ rpc: { timeout } })`, default 30000), which fires `ctx.abortSignal` with this code as its reason.',
		consequence: 'The call rejects with an RpcError, or a LiveError for `live.push`. A timed-out upload sends a cancel frame. The server may still have run the request. A timed-out effect call gives its slot back and its late result is ignored, though a late rejection is still reported; the handler itself keeps running.',
		automaticRecovery: 'None for RPCs, uploads or pushes. A timed-out stream subscribes again after the next reconnect. An offline replay that times out is dropped and reported. An effect starts its next waiting call in the released slot.',
		nextAction: 'Check server handler latency and connection health, and raise the timeout if the work is legitimately slow. Load large results in pages, so that a slow connection has room for the reply. Make non-idempotent calls safe to retry with an idempotency key. For an effect, find the call that never settles (an awaited promise without a timeout of its own) or raise `timeoutMs` for work that is legitimately slow.'
	}),
	TOO_MANY_UPLOADS: Object.freeze({
		cause: 'A new upload exceeds the per-session limit of uploads awaiting authorization, or the endpoint\'s `maxConcurrentPerSession`, `maxConcurrentPerUser` (default 16 per signed-in user across sessions), `maxConcurrentPerTenant` (default 100 per tenant across sessions) or `maxConcurrentTotal` (default 1,000 per process) limit. Admitted uploads, cancelled ones included, hold their slot until their handler returns.',
		consequence: 'The upload is refused before its handler runs. The client upload handle rejects with a TOO_MANY_UPLOADS RpcError.',
		automaticRecovery: 'None. The refused upload is not queued or retried.',
		nextAction: 'Limit concurrent uploads in the client and wait for active ones to finish. Raise the endpoint concurrency options if the load is legitimate.'
	}),
	UNAUTHENTICATED: Object.freeze({
		cause: 'A guard (`{ authenticated: true }` or a guard that throws a plain error) rejects a connection without an authenticated identity, a document or smooth topic subscribe is denied as unauthenticated, or `maskNotFound` masks an unknown path.',
		consequence: 'The call or subscribe is refused before application code. The caller receives an UNAUTHENTICATED RpcError or LiveError, and streams enter their error state.',
		automaticRecovery: 'None, except for the offline queue: with a `persistKey`, a queued call waits until the page loads again or `resumeOnline()` follows `simulateOffline()`. Other calls are not retried after sign-in.',
		nextAction: 'Sign the user in and reconnect so the connection carries an identity with `id`, `user_id` or `userId`. Check the guard and the auth wiring in the upgrade hook.'
	}),
	UNAVAILABLE: Object.freeze({
		cause: 'The server is draining for graceful shutdown, the subscribe hook of the app threw or gave an answer that cannot be read, a smooth owner lease expires while preparing a sync reply, a development reload changes the live handlers or their guards during a call, a live module that calls `live.middleware()` could not be loaded, a room enumeration snapshot exceeds its work, size, or authorization deadline, or the server publishes before `realtime().init` has loaded the modules that declare stream policies.',
		consequence: 'The call gets an error reply (RpcError on the client), or a server-side direct call throws a LiveError unless a `fallback` is configured. A smooth sync does not return an expired owner basis. A call crossing a development reload does not execute a stale handler or return a stale result. A room snapshot is refused before it can return a partially authorized list.',
		automaticRecovery: 'None for the rejected call. The client reconnects in the normal way once a draining server closes the socket; a refused stream asks again while its view is open and a document syncs again. A smooth view syncs again on the next connection, or when more commands wait than it can hold. A call refused during a development reload can be made again after the reload settles.',
		nextAction: 'Retry against a healthy instance. For repeated smooth sync expiry, check coordinator latency and slow application callbacks. Pass a `fallback` for direct calls so pages render degraded during deploys. Retry a development call after its reload settles; use idempotent operations when a completed call lost its result. Await `realtime().init(ctx)` before publishing during startup.'
	}),
	UNKNOWN: Object.freeze({
		cause: 'An RPC, batch, stream or upload error reply arrives with no `code` field, for example from an incompatible server or a custom handler that writes raw replies.',
		consequence: 'The pending call rejects with an UNKNOWN RpcError using the reply\'s `error` text, or the message `Unknown error` or `Upload failed`. Only the reply\'s `params` and `details` are carried onto the error, plus `issues` on a single RPC; other reply fields are not.',
		automaticRecovery: 'None.',
		nextAction: 'Inspect the raw reply frame in the browser network panel and check the server version. Make sure every error reply includes a code, by throwing a LiveError in handlers.'
	}),
	UPDATE_TOO_COMPLEX: Object.freeze({
		cause: 'One client update changes so many separate places in long arrays of plain values that Yjs would copy more than 268,435,456 of them, for example deleting every other one of 30,000 numbers. Or a stored document takes Yjs too long to build. `svelte-adapter-uws` releases after `0.6.0-next.99` have these limits.',
		consequence: 'The authority refuses the update and leaves accepted state intact. RPC callers receive UPDATE_TOO_COMPLEX with `limit` and `actual` in `params`. A mounted writer receives the refusal in `lastRefusal`.',
		automaticRecovery: 'The mounted writer discards the refused local replica and reloads accepted state so subsequent edits build on accepted clocks. If the update only arrived before its predecessor, the writer keeps its changes, syncs and sends them again. A stored document stays closed: the view asks again after `resync()` or a reconnect.',
		nextAction: 'For a stored document raise `maxSamePositionInserts` of the declaration. For an edit split such a change into several transactions while connected, or keep the records in a map keyed by id. Edits made while disconnected or before the first sync upload together, up to maxUpdateBytes in one update, whatever their transactions.'
	}),
	UPDATE_TOO_LARGE: Object.freeze({
		cause: 'One edit cannot be sent in parts that fit: a single value in it exceeds the document update budget or the adapter WebSocket payload limit, or the document has no room for the edit. With svelte-adapter-uws up to 0.6.0-next.99, edits also exceed the limit together.',
		consequence: 'The client refuses updates beyond either limit before sending. The server independently checks the update byte budget before copying or applying bytes.',
		automaticRecovery: 'The mounted writer discards the refused replica and reloads accepted state. Edits before the refused one are kept.',
		nextAction: 'Keep large values in several smaller ones. When larger edits are intentional, configure the applicable update, document or WebSocket payload limit.'
	}),
	VALIDATION: Object.freeze({
		cause: 'Arguments fail a `live.validated` or stream-args schema, or a server API is misused: invalid `live.push` or `live.notify` targets or options, alarm, tenant, `ctx.publish` jitter, publish data with no JSON form (a BigInt, a circular reference, a function or a symbol), `ctx.compensate` or `live.breaker` configuration.',
		consequence: 'A VALIDATION LiveError is thrown. Inside a handler it reaches the client as an RpcError with the message and, for schema failures, `issues`. At registration it fails at load time.',
		automaticRecovery: 'None.',
		nextAction: 'For schema failures, fix the input using `issues`. For other messages, correct the server code or configuration the message names and redeploy.'
	})
});

function registryGuidance(id) {
	const { cause, consequence, automaticRecovery, nextAction } = realtimeErrorDefinition(id);
	return Object.freeze({ cause, consequence, automaticRecovery, nextAction });
}

/** @type {Readonly<Record<string, Readonly<Guidance>>>} */
export const EVENT_GUIDANCE = Object.freeze({
	'replay.publish.incomplete': Object.freeze({
		cause: 'The replay buffer reported a storage, retention or live delivery failure, refused an application sequence (`reason` is `REPLAY_SEQ_NOT_INCREASING` or `REPLAY_SEQ_MODE`), or threw without confirming its outcome. `reason` is the code of the error if it has one, for example `REPLAY_SERIALIZATION_FAILED` for an event larger than `maxDataBytes`, `CIRCUIT_BROKEN`, `PG_SCHEMA_INCOMPATIBLE`, or the word of a Redis reply such as `OOM` or `READONLY`.',
		consequence: 'The outcome identifies what the buffer could confirm. A sequence refusal is delivered live once per event and omitted from the buffer, with the event reported at most once per refusal streak. A degraded write may have reached local subscribers without a durable row. A fanout-failed write was stored but may have reached only some subscribers.',
		automaticRecovery: 'For sequence refusals, Realtime delivers the event live and routes sparse or incomplete resumes to `delta.fromSeq`. An event that the buffer surely did not store and did not send also goes out live, without a number. After such an event, a lost reply or a partial delivery, the Redis and PostgreSQL stores have the pages of the topic load their stream again as soon as they accept writes. Realtime never repeats the write.',
		nextAction: 'For `REPLAY_SEQ_NOT_INCREASING`, concurrent writers are expected to route gaps through `delta.fromSeq`; for `REPLAY_SEQ_MODE`, retire or replace legacy counter-numbered replay buffers when convenient. For `REPLAY_SERIALIZATION_FAILED`, make the row smaller or raise `maxDataBytes` of the store. For other outcomes, inspect the backing store, repair retention for `retention-failed`, or reconcile the application event before retrying an `indeterminate` result.'
	}),
	'replay.buffer.silent': Object.freeze({
		cause: 'The app has a `replay` stream, a flag or a room, and its shared replay store does not say `tellsLostEvents: true`. The Redis and PostgreSQL stores do after `svelte-adapter-uws-extensions` 0.6.0-next.66.',
		consequence: 'An event that the store refuses still goes out live. A page that is offline at that moment is told on its return that it missed nothing, and keeps old rows until the next change. After a write whose reply was lost, open pages can miss the event as well.',
		automaticRecovery: 'None. Reported once at startup, with `CLUSTER_WORKERS` once by each worker.',
		nextAction: 'Update `svelte-adapter-uws-extensions` together with `svelte-realtime`. In a buffer of your own, call `sourceGap(platform, topic, { source: \'replay\' })` and refuse older cursors after a lost event, then set `tellsLostEvents: true` on it.'
	}),
	'replay.factory.unresolved': Object.freeze({
		cause: 'The topic function of a replay stream does not show all its topics: they begin with an argument, a variable or a `ctx` value, a helper builds them from `ctx` or an object, or a client subscribed with a value that contains `:` or `/`.',
		consequence: 'A worker without a subscriber for a topic delivers its events live but can leave them out of the replay buffer. A client that reconnects can miss those events.',
		automaticRecovery: 'The worker stores events for a topic once one of its own clients has subscribed to it.',
		nextAction: 'Start the name with literal text in the topic function itself, as in `(ctx, id) => \'inbox:\' + check(id)`, and refuse values with `:` or `/` there, or declare the prefix as a `topicMetadata` family with `replay: true` on every worker that publishes.'
	}),
	'stream.projection.direct-publish': Object.freeze({
		cause: 'The application published a row with `platform.publish`, `batch`, `publishBatched` or `topic()`, and the `transform` or `piiRedact` of the stream threw (reason `failed`) or removed the key the stream merges by (reason `missing-key`). Usually the application had projected the row already.',
		consequence: 'With `failed` the event is dropped, and without an `onError` the call throws. With `missing-key` the row goes out without its key, and clients cannot match it. Each stream reports once.',
		automaticRecovery: 'None for this event. The next publish runs the projection again.',
		nextAction: 'Pass the original row, also to `deleted` events and in tests that publish on `env.platform`. If a policy omits the key on purpose, set the stream\'s `key` to a field that stays.'
	}),
	'subscribe.tenant.unscoped': Object.freeze({
		cause: 'A connection with a tenant requested a bare wire topic.',
		consequence: 'The subscription returns FORBIDDEN before the application hook runs.',
		automaticRecovery: 'None. The server reports this once per worker.',
		nextAction: 'Use a tenant stream for private data or a shared surface (@s/) for shared data. For legacy names enable `allowUnscopedTopics: true` and authorize requests with `ctx.scope === "unscoped"`.'
	}),
	'subscribe.answer.unreadable': Object.freeze({
		cause: 'A `subscribe` hook answered with something other than `true`, `false`, `null`, `undefined` or a string, such as `403` or `{ allowed: false }`, or a `subscribeBatch` hook with something other than a plain object of such verdicts, `null` or `undefined`.',
		consequence: 'The subscribe is refused, for every topic of the call when the whole batch answer cannot be read. A topic that the page asks for itself gets INTERNAL_ERROR, a stream, document or smooth view UNAVAILABLE.',
		automaticRecovery: 'None. The hook is asked again on the next subscribe. The report repeats at most once a minute for each hook.',
		nextAction: 'Return `false` or a reason string to refuse, and `true`, `null` or nothing to allow. From `subscribeBatch` return a plain object with a verdict for each refused topic. A missing `await` inside that object also ends here.'
	}),
	'wire-subscribe.late-init': Object.freeze({
		cause: 'Clients connected while the application `init` was still waiting, before Realtime `init` enabled strict subscription checks.',
		consequence: 'The adapter may have accepted subscriptions sent in that interval without the strict check.',
		automaticRecovery: 'Realtime asks the adapter to reconnect the clients that hold a topic no stream call accounts for. They return under the strict policy. The others stay connected.',
		nextAction: 'Call `hooks.init(ctx)` before awaiting other setup, or export `open` from the same hook set. Live files that use what the setup prepares load once all of `init` has ended.'
	}),
	'alarm.due.failed': Object.freeze({
		cause: 'The alarm store threw or rejected while listing due alarms.',
		consequence: 'This recovery poll stops before claiming any rows. Local timers still run.',
		automaticRecovery: 'The next recovery poll queries the store again.',
		nextAction: 'Check store availability and the implementation of `due(nowMs)`.'
	}),
	'alarm.lazy.failed': Object.freeze({
		cause: 'Loading a live module threw or took longer than 10 seconds during an alarm recovery poll.',
		consequence: 'The alarms of that module stay in the store and the others fire. If the message says that the poll was skipped, a module with a cron job, effect, derived stream, aggregate, webhook or room action failed and no recovered alarm fires until it loads. Local timers continue.',
		automaticRecovery: 'Every recovery poll tries a failed module again. A module that is still loading is picked up when it finishes.',
		nextAction: 'Inspect server logs for the module load error and fix the broken live module.'
	}),
	'alarm.leader.failed': Object.freeze({
		cause: 'The `configureAlarm` leader callback threw.',
		consequence: 'The worker skips the recovery poll when `recovered` is true. Otherwise it drops the in-memory alarm because it cannot confirm leadership.',
		automaticRecovery: 'The next poll checks leadership again. A dropped in-memory alarm needs to be scheduled again.',
		nextAction: 'Make the leader callback a synchronous read of current lease state. Check the election service before rescheduling.'
	}),
	'alarm.misfire.skipped': Object.freeze({
		cause: 'An alarm was later than the stream allows. Compare `lateMs` with `misfireMs`. The `recovered` flag identifies a recovery poll.',
		consequence: 'The scheduler skips the callback and consumes any claimed durable row.',
		automaticRecovery: 'The scheduler does not retry a skipped alarm.',
		nextAction: 'Check worker stalls and recovery latency. Increase or omit `misfireMs` if late callbacks are acceptable.'
	}),
	'cron.leader.failed': Object.freeze({
		cause: 'The `configureCron` leader callback threw.',
		consequence: 'The worker skips jobs on this tick because it cannot confirm leadership.',
		automaticRecovery: 'The next tick checks leadership again without replaying the skipped tick.',
		nextAction: 'Check election health and have the callback read the current lease state synchronously.'
	}),
	'doc.admission.failed': Object.freeze({
		cause: 'A document validator, shared store operation or relay announcement failed. The op field identifies the affected step.',
		consequence: 'A failed validation leaves the accepted state intact. An interrupted storage acknowledgement can mean the commit succeeded. A missed relay can leave a reader behind.',
		automaticRecovery: 'The writer reloads after a reported refusal. A shared document reads the canonical snapshot on every successful sync.',
		nextAction: 'Inspect the original error with onError. Check shared storage and the validator before retrying. Resync to confirm the committed state.'
	}),
	'doc.erasure.unknown': Object.freeze({
		cause: 'The `erasure` method of the store passed to `startForgetCluster` failed or returned an invalid value while a page without a copy opened a document.',
		consequence: 'The document opened. If it was erased before this worker started, the worker does not know, and workers that do ignore its edits of this document.',
		automaticRecovery: 'Each sync of a page asks again until the document is open on this worker. A page that brings a copy is refused with `UNAVAILABLE` meanwhile, keeps its edits and tries again.',
		nextAction: 'Restore the erasure store. Then reload the pages that opened the document meanwhile.'
	}),
	'doc.cluster.peer-refused': Object.freeze({
		cause: 'Workers without an admissionStore enforce maxDocumentBytes and the adapter root-type limit (default 1,024 root types) on their own replica. Edits accepted on different workers fit separately and exceed a size or root-type limit together, or the workers use different limits.',
		consequence: 'The receiving worker keeps its own state, so people connected to different workers see different documents. The snapshot of the worker that holds the persist lease is the one stored.',
		automaticRecovery: 'A later sync applies the peer state once the combined document fits within the document size and root-type limits, for example after content is deleted or reduced on both sides.',
		nextAction: 'Raise maxDocumentBytes or keep documents well below size and root-type limits (store rows in one shared root map instead of a root container per row), and use the same limits on every worker. Use admissionStore when all workers have to agree on one limit. svelte_realtime_doc_peer_refusals_total counts these refusals by source.'
	}),
	'doc.shutdown.unsaved': Object.freeze({
		cause: 'A stopping server could not save every loaded shared document within 10 seconds. The `persist.store` hook failed or did not answer, or another worker held the lease of the document all the time. `documents` says how many are left, `waiting` how many of them wait for a lease.',
		consequence: 'Edits since the last save are lost, unless an editor with an open page comes back and uploads them. For the waiting ones, the worker with the lease usually has the edits and saves them, so the severity is only `warn`.',
		automaticRecovery: 'Open pages send their edits again when they reconnect. A last write is tried when the sockets close, but nothing waits for it.',
		nextAction: 'Check `doc.persist.failed` events from the same stop and the storage behind `persist.store`. Close it only in an `onShutdown` handler, which runs after the documents are saved.'
	}),
	'doc.persist.failed': registryGuidance(REALTIME_ERROR_IDS.DOC_PERSIST),
	'room.history.capture-failed': registryGuidance(REALTIME_ERROR_IDS.ROOM_HISTORY_CAPTURE),
	'room.presence.failed': Object.freeze({
		cause: 'The `presence` function of a room threw, or returned a value that JSON cannot hold: a BigInt, a cycle, a function or a symbol. `path` names the room and `location` the first such value.',
		consequence: 'The connection keeps the data stream of the room, but is not listed as a member and cannot become its host. If another tab of the same user is in the room, the user stays listed with the data of that tab.',
		automaticRecovery: 'The function runs again when the client subscribes again.',
		nextAction: 'Return plain JSON values from `presence`, for example `String(id)` for a BigInt id.'
	}),
	'room.store.failed': Object.freeze({
		cause: 'Redis is not reachable, or refuses the commands of the room lists. A mock client can lack a Lua runtime. The `code` attribute holds the first word of the Redis error.',
		consequence: 'Other servers do not see the members, hosts and room counts of this server until Redis answers.',
		automaticRecovery: 'The server repeats its writes until Redis takes them and then refreshes the views. The event is reported once per outage.',
		nextAction: 'Check the connection of `platform.redis`. If your Redis uses an ACL, allow `EVAL`, `EVALSHA` and `SCRIPT`.'
	}),
	'smooth.tick.callback-failed': registryGuidance(REALTIME_ERROR_IDS.SMOOTH_DRAIN),
	'lazy.registration.failed': registryGuidance(REALTIME_ERROR_IDS.LAZY_REGISTRATION),
	'reactive.chain.stopped': registryGuidance(REALTIME_ERROR_IDS.REACTIVE_CHAIN_STOPPED),
	'lazy.init.waiting': Object.freeze({
		cause: 'A call or a `.load()` has waited 5 seconds for the end of `init` in `src/hooks.ws`. Live files with `transform`, `piiRedact`, `replay`, `live.middleware()`, `live.rateLimits()` or `live.admission()` load after it, because they may use what it prepares. `init` is slow, or it awaits a request to its own server, which waits for `init` in turn. In `vite dev` a call can also wait for `init` in `src/hooks.server`, which SvelteKit runs with the first request.',
		consequence: 'Calls, streams and pages that use `.load()` get no answer meanwhile.',
		automaticRecovery: 'They go on when `init` ends. 30 seconds after the start they no longer wait: calls are refused with `OVERLOADED` and `.load()` throws `UNAVAILABLE` until `init` ends, for 5 minutes at most. Streams and the offline queue ask again by themselves. After the 5 minutes the live files load, and one that needs what `init` has not prepared yet stays broken until the restart. For `init` in `src/hooks.server` a call waits 5 seconds.',
		nextAction: 'Do not await a request to the own server in `init`; start it there without `await` instead. Make connections that can take that long in `init` of `src/hooks.server`, which ends before a built server listens.'
	}),
	'lazy.registration.stalled': Object.freeze({
		cause: 'The import of a live module has not finished after 60 seconds, usually because of a top-level `await`.',
		consequence: 'Every call waits for it, up to 4 MiB of calls for a connection and 64 MiB for the worker. Further calls get `OVERLOADED`. Its streams, effects, webhooks, aggregates and jobs are not active, and events published meanwhile are lost for them. The `path` attribute names the file.',
		automaticRecovery: 'The calls go on and the module becomes active if its import finishes later.',
		nextAction: 'Find the top-level `await` that does not settle in the module that the `path` attribute names. Give it a timeout, or move the work into a function.'
	}),
	'reactive.early-events.dropped': Object.freeze({
		cause: 'Live modules were still loading and more than 10,000 events, 64 MB of data or 20,000 topics waited for them, or the server stopped first. An aggregate that reads its reset generation keeps up to 10,000 events of its own, and all of them together 64 MB.',
		consequence: 'Effects, webhooks, aggregates or derived streams missed `attributes.dropped` events. With a `topic` a watcher of that topic missed them. Without one it is not known whether any of them had a watcher.',
		automaticRecovery: 'None for the lost events. Later events are delivered.',
		nextAction: 'Shorten the start of the live modules, or start busy sources later. Compare the affected data with the source of truth.'
	}),
	'lazy.configuration.failed': Object.freeze({
		cause: 'A configuration assertion failed after the lazy registration queue drained.',
		consequence: 'Requests can continue. The privacy gate still rejects invalid publishes.',
		automaticRecovery: 'The check runs again when new registrations finish loading.',
		nextAction: 'Check aggregate privacy settings and provide `privacySecret` for policies that require it.'
	}),
	'reactive.aggregate.snapshot-failed': Object.freeze({
		cause: 'A snapshot loader threw, rejected or did not finish in 60 seconds.',
		consequence: 'Readers can see the local total. A failed read delays broadcasts for up to ten seconds. A timeout releases them immediately.',
		automaticRecovery: 'Failed reads retry after 1, 2, 4 seconds and so on up to 60 seconds. A slow read can still supply its result.',
		nextAction: 'Check the snapshot store and its query deadline. Return an empty object when no state has been saved yet.'
	}),
	'reactive.aggregate.snapshot-overflow': Object.freeze({
		cause: 'More than 10,000 events or 64 MB of data arrived while one aggregate snapshot was loading.',
		consequence: 'The oldest events were discarded. The dropped count is in `attributes.dropped`.',
		automaticRecovery: 'The aggregate applies the newest events that fit and continues counting.',
		nextAction: 'Shorten the query or reduce the input rate. Reconcile the total against the source of truth.'
	}),
	'reactive.aggregate.window-failed': Object.freeze({
		cause: 'An aggregate window failed during publication (`phase` is `publish`) or reducer initialization (`phase` is `init`).',
		consequence: 'A failed publish can leave subscribers with an old value. A failed initialization leaves the previous window state in use.',
		automaticRecovery: 'The timer stays active. The next boundary can publish and initialize again.',
		nextAction: 'Check the reducer initialization and combine functions. For perturb or hybrid privacy settings, check that `privacySecret` is configured.'
	}),
	'reactive.leader.failed': Object.freeze({
		cause: 'The leader function passed to `realtime({ leader })` or `configureCron` threw when an event for a `leaderOnly` watcher or an outbound webhook arrived.',
		consequence: 'This worker skips `leaderOnly` effects, derived streams and aggregate outputs and all outbound webhooks. If it is the leader, nobody runs them.',
		automaticRecovery: 'The leader function is asked again for the next event. The failure is reported again only after it has answered in between.',
		nextAction: 'Check election health and have the callback read the current lease state synchronously. Repeat important work that was skipped meanwhile.'
	}),
	'reactive.leader.no-bus': Object.freeze({
		cause: 'A leader is configured without a bus, and an event for a `leaderOnly` watcher or an outbound webhook was published on a worker that is not the leader. The relay between the workers of `CLUSTER_WORKERS` reaches browsers, not watchers.',
		consequence: 'No worker runs the effect or webhook for such an event, and derived streams and aggregates miss it. Reported once per worker.',
		automaticRecovery: 'None.',
		nextAction: 'Pass the Redis bus to `realtime({ bus, leader })`, also between the workers of one machine.'
	}),
	'reactive.source.follow-failed': Object.freeze({
		cause: 'The sharded bus could not update its subscription for a watcher or for the topic of an open stream.',
		consequence: 'A page whose topic was refused gets `UNAVAILABLE`. A watcher can miss remote updates or keep receiving traffic for a source it no longer uses.',
		automaticRecovery: 'The next registration refresh reconciles the active sources. Events missed during the gap are not replayed.',
		nextAction: 'Check the Redis connection and topic limit, then reload the affected modules or restart the worker and refresh its state.'
	}),
	'reactive.derived.empty-sources': Object.freeze({
		cause: 'A dynamic derived source factory returned no source topics.',
		consequence: 'The subscription has no source watches to trigger recomputation.',
		automaticRecovery: 'A later activation evaluates the source factory again.',
		nextAction: 'Check the subscription arguments and return a non-empty array of source topics.'
	}),
	'shutdown.scheduler-stop.failed': Object.freeze({
		cause: 'Stopping the scheduler during graceful shutdown threw.',
		consequence: 'The shutdown gate remains closed to new work. Draining and teardown continue.',
		automaticRecovery: 'Shutdown does not retry the failed stop.',
		nextAction: 'Check timer cleanup and ensure the scheduler releases its resources on shutdown.'
	}),
	'shutdown.handler.failed': Object.freeze({
		cause: 'An `onShutdown` handler threw or rejected.',
		consequence: 'The handler may have left resources open. Remaining teardown handlers still run.',
		automaticRecovery: 'The process does not retry the failed handler.',
		nextAction: 'Check each teardown callback and handle partial cleanup before the shutdown deadline.'
	}),
	'smooth.empty.failed': Object.freeze({
		cause: 'The `live.smooth()` callback `onEmpty` threw.',
		consequence: 'The room was removed, but application cleanup may be incomplete.',
		automaticRecovery: 'The callback runs again when a new room becomes empty.',
		nextAction: 'Check the cleanup callback and make resource release safe after partial failure.'
	}),
	'smooth.tick.failed': Object.freeze({
		cause: 'The `live.smooth()` callback `onTick` threw.',
		consequence: 'The tick still publishes drained updates. The remaining callback work is skipped.',
		automaticRecovery: 'Later ticks can invoke the callback again. Only the first failure per room record emits this event.',
		nextAction: 'Inspect the tick callback for assumptions about missing entities or incomplete world state.'
	}),
	'close.tenant.failed': Object.freeze({
		cause: 'A socket closes with a manual subscription whose tenant resolver throws or returns an invalid tenant.',
		consequence: 'Its untracked unsubscribe hook is skipped. Hooks for tracked RPC subscriptions use their admitted tenant and user, and essential connection cleanup continues.',
		automaticRecovery: 'None for the skipped hook. Other connections continue normally.',
		nextAction: 'Fix the tenant resolver so it returns a valid tenant for manual subscriptions during close. Use tracked stream subscriptions when cleanup must retain the tenant admitted at subscribe time.'
	}),
	'rpc.context.failed': Object.freeze({
		cause: 'Building an RPC context fails, for example because the tenant resolver throws or returns an invalid tenant.',
		consequence: 'The handler does not run and its admission permit is released. Calls with a response receive INTERNAL_ERROR with a generic message; volatile calls have no response. Tenant values and the resolver error are omitted from this diagnostic.',
		automaticRecovery: 'The next call builds a new context and can succeed after the resolver is fixed.',
		nextAction: 'Check the tenant resolver and the reported RPC path. The configured onError callback can inspect the original error on the server.'
	}),
	'rpc.dispatch.failed': Object.freeze({
		cause: 'Asynchronous RPC dispatch rejects outside its ordinary request error handling, for example when response delivery throws.',
		consequence: 'The dispatch did not complete. The calling client may receive no response and time out. The rejection is observed so it does not become an unhandled rejection.',
		automaticRecovery: 'None for that call. Subsequent calls can still run.',
		nextAction: 'Inspect the transport and server callbacks for thrown errors. Make delivery and telemetry callbacks safe to call during connection shutdown.'
	}),
	'alarm.execution.failed': Object.freeze({
		cause: 'A room\'s `onAlarm` handler throws or rejects, or the alarm fires with no platform captured. The event is logged after `onError` observers run.',
		consequence: 'That alarm\'s work did not finish, and anything it would have published is missing. With a durable store the execution is kept and marked failed. An in-memory alarm is used up.',
		automaticRecovery: 'None for this alarm. It is not retried, and a durable failed execution waits for an explicit `requeue`. Other alarms and the scheduler keep running.',
		nextAction: 'Fix the handler error shown by your `onError` observer. For durable alarms, check the execution with `getExecution` or `executions`, then call `requeue` with a new `at`, or `complete` to discard it. Make retried effects idempotent with `ctx.alarm.idempotencyKey`.'
	}),
	'alarm.execution.retained': Object.freeze({
		cause: 'After a durable alarm ran, the store\'s `complete` or `fail` call rejected, so the outcome was not recorded.',
		consequence: 'The record may still show as claimed, or a completion may have committed without being acknowledged. The handler may or may not have finished; the `outcome` attribute says whether it succeeded.',
		automaticRecovery: 'None. The callback never runs again on its own, and abandoned claims do not expire.',
		nextAction: 'Fix the store problem. Look up the execution with `getExecution` and check the application side effects. Then call `complete` to discard it, or `requeue` with `allowAbandoned: true` once you have confirmed its worker stopped.'
	}),
	'alarm.recovery.unresolved': Object.freeze({
		cause: 'The recovery poll finds a due durable alarm whose stored id or path matches no registered `onAlarm` handler in this release, or whose id matches more than one handler.',
		consequence: 'The alarm does not run. Its row is kept in the store unclaimed, so no data is lost, but the scheduled work is delayed until a compatible release handles it.',
		automaticRecovery: 'Each later poll skips the row again. It runs automatically once a release that resolves it handles the poll. The event is logged once per id or path.',
		nextAction: 'Restore or rename the stream that declares this alarm id, remove the duplicate id, or roll back to a compatible release. Check the `alarmId`, `path` and `reason` attributes.'
	}),
	'alarm.store.incompatible': Object.freeze({
		cause: 'configureAlarm({ store }) received a non-object value (such as an uncalled store factory) or a store object missing one or more required scheduling/execution or operator-contract methods.',
		consequence: 'configureAlarm throws before installing the store, leaving any previously configured alarm store intact.',
		automaticRecovery: 'None. Configuration must be retried with a compatible store.',
		nextAction: `Pass a store object implementing every missing method listed in the \`missing\` attribute (call a store factory first if \`reason\` is \`not-an-object\`). If using a legacy Redis or PostgreSQL store from svelte-adapter-uws-extensions, upgrade to ${ALARM_STORE_MIN_EXTENSIONS_VERSION} or later.`
	}),
	'breaker.open': Object.freeze({
		cause: 'A `live.breaker` wrapper finds its breaker open: `guard()` throws `CircuitBrokenError`, or `isOpen()` returns true. This is logged once per open period.',
		consequence: 'The wrapped operation is not run. The caller gets the configured `fallback`, or a SERVICE_UNAVAILABLE error when no fallback is set.',
		automaticRecovery: 'The breaker library decides when to let calls through again. The first call that passes resets the report, so the next open period is logged again.',
		nextAction: 'Investigate the failing dependency behind the breaker named in the `name` attribute. Check that the fallback is acceptable for users while the breaker stays open.'
	}),
	'cron.execution.failed': Object.freeze({
		cause: 'A cron handler throws or rejects during a matching tick, or publishing its return value fails.',
		consequence: 'That tick\'s run is lost and its result is not published. The cron error metrics increase.',
		automaticRecovery: 'None for the failed tick, which is not retried. The job runs again at its next matching slot, and other jobs are not affected.',
		nextAction: 'Fix the handler error recorded under `path` and `error`. If a missed run matters, make the job catch up on its next run or trigger the work manually.'
	}),
	'idempotency.name.missing': Object.freeze({
		cause: 'A `live.idempotent()` wrapper runs behind an application function, so registration could not give it a route of its own. `reason` is `several-routes` when a second route runs a wrapper that another one, or a call without a route, has run before, `several-wrappers` when two different ones used the same key in one route (reported in development only), and `no-route` when the wrapper got a context without a route, for example one the application built itself. Emitted once per wrapper. A wrapper that is created anew for each call is not reported for serving several routes. It is also `several-routes` when a route owns the wrapper, but its module imports it from outside `src/live` and a handler calls it too.',
		consequence: 'With `several-routes` calls through the second route fail before the handler runs. If one of the routes owns the wrapper, both keep results of their own instead, so an equal key runs once in each. With `several-wrappers` and `no-route` the wrappers share their results: an equal key in the same store returns the result of the other one.',
		automaticRecovery: 'None. Calls go on with the behavior described here.',
		nextAction: 'Set `name` in the options of `live.idempotent()`. Wrappers with the same name share their results, wherever they run. If routes must not share, create one wrapper for each.'
	}),
	'delivery-authorization.replaced': Object.freeze({
		cause: 'The hooks of a second `realtime()` call, with a different `authorizeDelivery` function or options, run on a worker that already has an active delivery policy.',
		consequence: 'The newer policy decides every frame from then on. The replaced policy is retired for good, and its hooks are refused from then on.',
		automaticRecovery: 'The takeover happens on its own and needs no reinstall. This is expected after a dev reload of `hooks.ws`.',
		nextAction: 'In production, make sure only one `realtime()` call with `authorizeDelivery` has its hooks mounted per worker. In development after a hook reload, no action is needed.'
	}),
	'delivery-authorization.stale': Object.freeze({
		cause: 'A hook from a `realtime()` call whose delivery policy a newer policy has retired runs again. This is logged once per platform.',
		consequence: 'Each connection reaching such a hook is closed with code 1011 and is not served. For a retired call, `init` throws.',
		automaticRecovery: 'None for the retired call, which never takes back over. Clients served by the active policy are not affected, and closed clients can reconnect.',
		nextAction: 'Remove the stale `realtime()` hooks so that only the active call\'s hooks are exported, or restart the server.'
	}),
	'delivery-authorization.unavailable': Object.freeze({
		cause: 'A hook tries to install the configured `authorizeDelivery` policy and fails, typically because the adapter has no `platform.authorizeDelivery` or because `deliveryAuthorizationOptions` differ from the installed ones. This is logged once per platform.',
		consequence: 'The connection is closed with code 1011 before realtime serves it. No unchecked frames are delivered.',
		automaticRecovery: 'Every later hook tries the install again, but a lasting cause keeps closing connections.',
		nextAction: 'Upgrade svelte-adapter-uws to a release that provides `platform.authorizeDelivery`, or remove `authorizeDelivery`. If the options changed, restart the server. Check the `error` attribute.'
	}),
	'delivery-authorization.unguarded': Object.freeze({
		cause: 'Neither `init` nor `open` from the `realtime()` call ran first, so a `message`, `unsubscribe` or `close` hook installed the delivery policy. This is logged once per platform.',
		consequence: 'That connection was open before any policy existed and may already have received unchecked frames. It is still served, and every frame after the install is checked.',
		automaticRecovery: 'The policy stays installed and is applied to all later frames. Frames sent before the install are not checked afterwards.',
		nextAction: 'Export `init` (or at least `open`) from the same `realtime()` call that configures `authorizeDelivery`.'
	}),
	'wire-subscribe.unavailable': Object.freeze({
		cause: 'A hook other than `realtime().init` (`open`, `subscribe`, `subscribeBatch`, a `message` hook, `handleRpc`, or a cron or derived capture) asked a platform object for strict wire-subscribe authorization, and `platform.authorizeWireSubscribe` threw, answered something other than `strict`, or is missing (for example on an older adapter or a wrapper that lost the inherited method without an armed `open` or `subscribe` hook). Reported once per platform owner or socket.',
		consequence: 'On connection hooks (`open`, `subscribe`, `subscribeBatch`, `message`, `createMessage`, `handleRpc`), the connection is closed with WebSocket code 1011 and the frame or subscribe is refused. An app that exports `open` or `subscribe` from `realtime()` records each armed socket there, so a custom seam passed to `handleRpc` afterwards is not closed. On a cron or derived capture there is no socket to close, and connections without an armed hook will close.',
		automaticRecovery: 'None for the closed connection. Every later connection or frame asks its platform again until a platform confirms `strict`.',
		nextAction: 'Upgrade svelte-adapter-uws to a release whose `platform.authorizeWireSubscribe` answers `strict`, and export `init` (and `open`) from `realtime()` so startup fails closed. A hybrid app that relies on raw client subscribes [opts out](multi-tenancy.md#allow-raw-client-subscriptions) with `realtime({ authorizeWireSubscribe: false })`; hand-written test mocks answer `authorizeWireSubscribe: () => \'strict\'`, use `createTestEnv`, or opt out. Check the `answer`, `closeCode` and `error` attributes.'
	}),
	'direct-call.fallback.used': Object.freeze({
		cause: 'A server-side direct call to a live function, such as a `.load()` from SSR, throws during the guard, validation, loader or filter, and the call was given a `fallback` option.',
		consequence: 'The caller gets the configured fallback instead of real data, so the rendered page shows placeholder content for that stream. The original error is not rethrown.',
		automaticRecovery: 'None for this call. The next direct call runs the function again from the start.',
		nextAction: 'Fix the error reported in the `error` attribute for `path`. Make sure the fallback value renders sensibly. Use `onError` if you need the raw error.'
	}),
	'erasure.forget-user-id.invalid': Object.freeze({
		cause: 'The `forgetUserId` function of a dead-letter store returned an object, an array, a boolean, `NaN` or `Infinity`. The `store` attribute names the store. The value is left out.',
		consequence: 'The record is kept without a user, so `live.forget` cannot erase it. Each store reports once.',
		automaticRecovery: 'None. Records stored before the function is fixed stay without a user until they expire or are removed.',
		nextAction: 'Return a string, a finite number or a bigint, or `null` for a record that belongs to nobody. Convert other ids, such as a database object id, with `String()`.'
	}),
	'forget-cluster.needs-attention': Object.freeze({
		cause: 'The worker named in `slot` failed to finish `job` on 24 consecutive attempts.',
		consequence: 'The request remains open. Keep writes fenced until every worker confirms completion.',
		automaticRecovery: 'The worker keeps trying once an hour. It reports this event once while it retains the job in memory.',
		nextAction: 'Check the failed steps, repair their stores or policies and call `await cluster.drain()` on the worker.'
	}),
	'forget-cluster.slot-kept': Object.freeze({
		cause: 'A server that takes part in cluster erasure stopped, or ended a refused start, and its erasure store did not take the slot back within 5 seconds, or a loaded shared document could not be saved. Often Redis or PostgreSQL was away, or an erasure step was still running. The slot is in the `slot` attribute.',
		consequence: 'The slot stays held by the process that is stopping. A start without `replace` is refused with the name of the slot and its holder. Erasures wait for the slot.',
		automaticRecovery: 'None. A slot never expires, because nobody else can know whether its process is gone.',
		nextAction: 'Make sure that the old process is gone and the store answers. Then start with `replace: await store.owner(slot)`.'
	}),
	'forget.incomplete': Object.freeze({
		cause: '`live.forget` attempted every erasure surface and at least one in-memory surface, named document or the durable store failed or did not answer within the optional `configureForget({ timeoutMs })`. The surfaces are listed in `failedSurfaces`.',
		consequence: 'The user\'s data may still exist on the listed surfaces. The call rejects with FORGET_INCOMPLETE, or FORGET_STORE_FAILED when the durable store failed. `onForget` does not run.',
		automaticRecovery: 'None. The erasure is not retried automatically, although owner changes the store already committed are still announced. With a job store the `job` attribute names the job recorded as failed.',
		nextAction: 'Fix the failing surface: a missing dead-letter `purgeUser`, a missing aggregate reset policy, or a store outage. Then call `live.forget` again with the same user and tenant, or `resumeForgetJobs()` with a job store.'
	}),
	'forget.job-evicted': Object.freeze({
		cause: 'The in-memory erasure job store was full and dropped an exhausted job to record a new erasure. The `job` attribute is the dropped job reference.',
		consequence: 'The exhausted job is gone from the store, so it no longer lists or resumes. Its shared steps may still hold the user data it was meant to erase.',
		automaticRecovery: 'None.',
		nextAction: 'Resolve exhausted jobs promptly with `resumeForgetJobs({ exhausted: true })` or `abandonForgetJob(id)`, raise `max`, or use a durable job store. Rerun the erasure for the dropped job if it was not finished.'
	}),
	'forget.job-exhausted': Object.freeze({
		cause: 'An erasure job failed on 24 runs. The `job` attribute is the job reference, `code` the last failure code and `attempts` the runs made.',
		consequence: 'The job stays listed with status `exhausted` and keeps the user id, but no longer runs by itself. The surfaces in its last error may still hold the user data.',
		automaticRecovery: 'None. An exhausted job only runs again on request.',
		nextAction: 'Find the cause from the error surfaces of the job (a store outage, a dead-letter store without `purgeUser`, an aggregate without a reset policy), fix it, and run `resumeForgetJobs({ id })`, or `resumeForgetJobs({ exhausted: true })` for every exhausted job. If the erasure cannot be finished, record why and call `abandonForgetJob(id)`.'
	}),
	'forget.local-dropped': Object.freeze({
		cause: 'A process stopped keeping the open in-memory erasure steps of a job. The `reason` attribute says why: `full` (it already owes 10,000 jobs, none of them exhausted, so the new job is not kept), `evicted` (an exhausted job made room for a new one) or `expired` (an exhausted job reached a day without being resumed) or `reset` (`configureForget(null)` dropped an exhausted job). The `job` attribute names the job.',
		consequence: 'This process no longer retries those in-memory steps, so its in-memory state may still hold the user data.',
		automaticRecovery: 'None.',
		nextAction: 'Find why in-memory erasure keeps failing in this process (a dead-letter store without `purgeUser`, an aggregate without an erasure policy, a document declaration without `drop`) and fix it, then call `live.forget` again on this process for the affected user.'
	}),
	'forget.local-exhausted': Object.freeze({
		cause: 'The in-memory erasure steps a process owes for a job are no longer retried by themselves. The `reason` attribute is `attempts` (they failed on 24 tries) or `blocked` (what is left can never succeed as configured: an aggregate without an erasure policy, a document declaration without `drop`); the holders that did succeed are never run again. `job` names the job and `attempts` the tries made.',
		consequence: 'The steps stay listed in the `local` field of the job on that process for up to a day. Its in-memory state may still hold the user data.',
		automaticRecovery: 'None. The steps only run again on request.',
		nextAction: 'Fix the cause shown by the `forget.incomplete` events of the job, then call `resumeForgetJobs({ exhausted: true })` or `resumeForgetJobs({ id })` on the same process, or `abandonForgetJob(id)`.'
	}),
	'forget.run-overdue': Object.freeze({
		cause: 'An erasure run has been going for 15 minutes, and again for every further 15 minutes, usually because a store call is slow or never returns and no `timeoutMs` is configured. The `job` attribute is the job reference and `runningMs` how long the run has gone on.',
		consequence: 'The run keeps its job, renewing the lease, so no other run starts on it while it lasts.',
		automaticRecovery: 'None. The run goes on until its store calls return.',
		nextAction: 'Find the store call that is slow or hangs, and set `configureForget({ timeoutMs })` so a hung call fails instead of holding the run. If the run is stuck, `abandonForgetJob(id)` cancels it: at once on its own process, and from any other process at its next lease renewal; the job then ends abandoned.'
	}),
	'forget.job-unrecorded': Object.freeze({
		cause: 'An erasure run finished, completed or failed, but the job store wired with `configureForget({ jobs })` threw, rejected or answered false (the run no longer held the job) when its outcome was recorded. The `job` attribute is the job reference and `outcome` the result that was not recorded.',
		consequence: 'The erasure result returned to the caller is accurate, but the job stays unfinished in the store and still holds the user id until a later run completes it.',
		automaticRecovery: 'None. The job is due again once the lease of its run expires; the next `resumeForgetJobs()` on any process (or the `resumeIntervalMs` timer) finishes the shared steps still open.',
		nextAction: 'Fix the job store, then call `resumeForgetJobs()` so the job reaches a recorded outcome.'
	}),
	'forget.owner-succession-unannounced': Object.freeze({
		cause: 'The erasure store reports room owner changes caused by the erasure, but there is no erasure platform and no captured server platform to publish them through.',
		consequence: 'The owner changes are committed in the store, but subscribers on the rooms\' owner topics are not told about the new owner and may keep showing the erased owner. The erasure itself is not affected.',
		automaticRecovery: 'None. Running the erasure again does not re-announce these changes, because the store already committed them.',
		nextAction: 'Configure `configureForget({ platform })`, or initialize the server before running erasures, for example on a separate erasure runner. Have affected clients reload the rooms; the `count` attribute says how many changes went unannounced.'
	}),
	'invariant.violated': Object.freeze({
		cause: 'An internal runtime consistency check fails. Severity warn marks a recoverable violation; fatal marks state that could deliver messages to the wrong place. The message is the category name.',
		consequence: 'Warn: the violation is counted and processing continues. Fatal: on the server the worker exits with code 78 once the current callback finishes, and its connections drop.',
		automaticRecovery: 'Warn: none needed, processing continues. Fatal: none within the process; recovery depends on the process supervisor restarting the worker.',
		nextAction: 'Restart a worker that exited with code 78. Record the category, its context and the `svelte_realtime_assertion_violations_total` metric, and report them to the maintainers with the versions you run.'
	}),
	'operational.sink.failed': Object.freeze({
		cause: 'The sink installed with `setOperationalEventSink` throws or rejects while handling an operational event.',
		consequence: 'The original event is written to the console instead, so it is not lost, but it does not reach your logger or collector.',
		automaticRecovery: 'The sink stays installed, and every later event is sent to it again. Console fallback applies only to events that fail.',
		nextAction: 'Fix the sink so it never throws or rejects. Check the `originalSource` and `originalEvent` attributes to find the events your collector missed.'
	}),
	'poll.tick.failed': Object.freeze({
		cause: 'A `live.poll` callback throws, or the promise it returns rejects, on one interval tick.',
		consequence: 'The work of that tick is lost and anything it would have published is missing for that interval.',
		automaticRecovery: 'The interval stays active and calls the callback again at the next tick.',
		nextAction: 'Fix the callback error shown in the `error` attribute. If the data source supports it, replace polling with `live.stream` and `invalidateOn`, `live.derived` or a per-room alarm scheduled with `ctx.setAlarm()`.'
	}),
	'reactive.derived.timeout': Object.freeze({
		cause: 'A background computation for the derived export at `path` remained pending for `timeoutMs` milliseconds.',
		consequence: 'The run gives up its slot and reports TIMEOUT. The underlying work continues. An explicit deadline discards its late result. With the default deadline a still-current result can publish.',
		automaticRecovery: 'The latest pending change runs when fewer than two calls remain unresolved for that output. Otherwise it waits for one to settle.',
		nextAction: 'Check the query or remote call inside the computation and give it its own deadline. Set timeoutMs on live.derived to allow more time for slow reads.'
	}),
	'reactive.derived.failed': Object.freeze({
		cause: 'Recomputing a `live.derived` stream throws after a source event, in its compute function, its middleware or while publishing the result.',
		consequence: 'No new value is published for the `topic`. Subscribers keep the last value they received, which may now be out of date.',
		automaticRecovery: 'If another source event arrived during the failed run, it recomputes immediately. Otherwise the next source event triggers a recompute.',
		nextAction: 'Fix the compute error reported in the `error` attribute. Check that the source streams return data in the shape the derived function expects.'
	}),
	'aggregate.generation.store-required': Object.freeze({
		cause: 'A reset aggregate (`live.aggregate(..., { forget: \'reset\' })`) was registered alongside a detected cluster signal (multiple adapter workers, a cluster bus, a cron or alarm leader gate, or a smooth, CRDT, or topicBroadcast coordinator) without configuring a shared `aggregateGenerationStore`.',
		consequence: 'Eagerly registered reset aggregates fail startup immediately; lazily registered ones log an error on first lazy drain and stay closed (rejecting loads and suppressing output) rather than serving worker-local generations. Emitted once per process.',
		automaticRecovery: 'None until a shared `aggregateGenerationStore` is configured across all workers.',
		nextAction: 'Configure `realtime({ aggregateGenerationStore: store })` with the same namespace and backing store on every worker before aggregate use, as described in `docs/aggregate-generations.md`.'
	}),
	'deployment.capability.missing': Object.freeze({
		cause: 'The server encountered a framework configuration whose required capability is missing. The reason is one of tenant-platform, shared-platform, shared-replay-store, push-topic-platform, crdt-plugin, crdt-document-budget, crdt-same-position-inserts, crdt-admission-store, smooth-plugin, smooth-command-drain, smooth-cluster-ownership, room-owner-workers, lock-workers, idempotency-workers or crdt-workers.',
		consequence: 'The operation returns its typed error (INTERNAL_ERROR, UNAVAILABLE for clustered document validation without admissionStore, VALIDATION for a shared stream with replay whose store has no forgetTenantId, or VALIDATION for live.push({ topic }) without requestTopic; fire-and-forget live.notify({ topic }) resolves without delivering). With room-owner-workers no room has a host and ownerOnly actions answer FORBIDDEN. With lock-workers, live.lock calls answer UNAVAILABLE. With idempotency-workers, live.idempotent calls with a key do. With crdt-workers no document opens, and the page gets UNAVAILABLE. Requests with the same configuration fault share one operator report in this runtime.',
		automaticRecovery: 'After fixing the configuration, retry the operation. Restart the server when changing an installed dependency or a cached authority factory.',
		nextAction: 'Read the capability and version requirement in the message and update the named component, or initialize the server platform before publishing or pushing. For room-owner-workers, set platform.redis or run one I/O worker. For lock-workers, pass the lock option as described in `docs/concurrency.md`, or run one worker. For idempotency-workers, pass the store option as described in `docs/idempotency.md`, or run one I/O worker. For crdt-workers, set platform.crdt as described in `docs/shared-documents.md`, or run one I/O worker.'
	}),
	'deployment.workers.unshared': Object.freeze({
		cause: 'With `CLUSTER_WORKERS` above 1, a feature was used that keeps its state in the memory of one worker, without the option that shares it. The `reason` attribute names it: push-user, push-session, push-topic and push-hooks (`live.push` and `live.notify`), room-lists, alarms, smooth or dead-letters. With push-hooks a connection registry is set, but for ten seconds it knew no user of this worker although some were connected: its hooks are not called, its `identify` finds no user, or Redis does not answer. A compute worker reports push and dead-letters with a single I/O worker too, because it has no connections and a list of its own.',
		consequence: 'The feature goes on with what this worker knows. A push or notify reaches only connections of this worker, a room list starts with the people and rooms of this worker and can lose somebody who is still there, an alarm can only be moved or cancelled on the worker that set it and runs once for each worker that set it, undelivered webhooks are listed and replayed only on the worker that sent them, and a `live.smooth` room runs once in every worker, so people on different workers do not see each other or see old positions.',
		automaticRecovery: 'None. Each worker reports each reason once, when the feature is first used, dead-letters when it is configured.',
		nextAction: 'Set the option that the message names, or run one I/O worker. For push-hooks, wire the registry as in `docs/push.md`; nothing is to be done if its `identify` leaves out guests on purpose. The guide on [several workers](clustering.md#what-each-worker-keeps-for-itself) lists every feature with its option.'
	}),
	'rpc.module.load-failed': Object.freeze({
		cause: 'Loading the live module behind a called path threw, for example a syntax error saved in development or a module whose top level throws. A path whose handler is already loaded serves the call directly and never reaches this event.',
		consequence: 'The call is answered INTERNAL_ERROR with a generic message; the load error stays on the server in the `error` attribute. Each distinct error message is reported once per path while fewer than 256 paths and messages are tracked; past that bound every failure is reported.',
		automaticRecovery: 'The entry stays lazy, so the next call loads the module again. In development a saved fix loads on that next call. In production Node caches the failed import, so every later call fails the same way until the process restarts.',
		nextAction: 'Fix the module named by the `path` attribute using the `error` attribute. In development, save the corrected file; in production, deploy the fix and restart the process.'
	}),
	'reactive.effect.overflow': Object.freeze({
		cause: 'A `live.effect` receives a publish while `maxConcurrent` calls are running and `maxQueued` more are waiting, with `overflow` set to `reject` (the default). The `effect` attribute names the registration.',
		consequence: 'The call for that publish is skipped, and so is every call for a publish that arrives while the queue is full. This event and the `onError` report (path `effect`, code `OVERLOADED`) come once per overflow episode, which lasts until the queue is back to half of `maxQueued`; each skip counts in `svelte_realtime_background_total` with result `rejected`.',
		automaticRecovery: 'The effect takes new publishes again as soon as its queue has room. Once the queue is back to half of `maxQueued`, a `reactive.effect.overflow.ended` info event reports how many calls the episode skipped, and the next overflow starts a new episode.',
		nextAction: 'Find why the effect handler is slow or stalled (a hung query or remote call). Raise `maxConcurrent` or `maxQueued` only if the work can keep up, or use the `coalesce` overflow when only the latest event matters.'
	}),
	'reactive.effect.timeout': Object.freeze({
		cause: 'Calls of a `live.effect` stay pending for its `timeoutMs` (default 30000) after they started. The `effect` attribute names the registration, `released` counts the calls and `abandoned` counts every released call still running.',
		consequence: 'Each such call gives its slot back, so the effect keeps taking new publishes; its handler is not stopped, its late result is ignored (a late rejection is still reported), and the next call runs alongside it, so `maxConcurrent: 1` no longer serializes those calls. Released calls count against a total of twice `maxConcurrent` calls alive, so an effect whose calls never settle stops starting calls until one settles: its queued and oldest-age gauges rise and, once `maxQueued` calls wait, new publishes are rejected with `OVERLOADED`. The `onError` handler hears path `effect` with code `TIMEOUT`, once per deadline check that released calls, and each released call counts in `svelte_realtime_background_total` with result `timeout`.',
		automaticRecovery: 'The released slots run the next waiting calls at once while fewer than twice `maxConcurrent` calls are alive; each released call that finally settles lets another waiting call start.',
		nextAction: 'Find the awaited work in the handler that never settles (a remote call or query without a timeout of its own) and give it a deadline. Raise `timeoutMs` only for work that is legitimately slower.'
	}),
	'reactive.effect.failed': Object.freeze({
		cause: 'A `live.effect` handler throws or rejects while running for a publish on one of its watched source topics.',
		consequence: 'The side effect for that publish did not complete. The publish itself and delivery to subscribers are not affected. The global `onError` handler, if set, receives the error with path \'effect\'.',
		automaticRecovery: 'None for the failed event; it is not retried. The effect stays registered and runs again on the next publish to its source topic.',
		nextAction: 'Fix the handler that the `effect` attribute names, using the `error` attribute. Make the effect idempotent or add your own retry if a missed run matters. Effects run on every replica, so leader-gate side effects that must run once.'
	}),
	'rpc.binary-header.parse-failed': Object.freeze({
		cause: 'A frame starting with the binary RPC marker has a header that is not valid JSON or cannot be decoded. Emitted only in development (`NODE_ENV` not \'production\').',
		consequence: 'The frame is not treated as an RPC and gets no RPC response. It falls through to custom message handling such as `onUnhandled`, and the calling client waits until its RPC timeout rejects with TIMEOUT.',
		automaticRecovery: 'None. The frame is not retried or answered.',
		nextAction: 'Check the client that sends binary calls. Use the shipped client or match its wire framing exactly; a hand-built or mismatched client is the usual cause.'
	}),
	'rpc.binary.execution-failed': Object.freeze({
		cause: 'A `live.binary` handler, its guard, `beforeExecute`, or a middleware throws something that is not a LiveError.',
		consequence: 'The call fails. The client gets INTERNAL_ERROR with a generic message and the request id; the raw error is hidden from the client. The `onError` option, if set, receives the error.',
		automaticRecovery: 'None. The call is not retried by the server.',
		nextAction: 'Use the logged path, requestId and error to fix the handler. Throw a LiveError with a specific code for expected failures so clients get a meaningful code.'
	}),
	'rpc.execution.failed-after-answer': Object.freeze({
		cause: 'A middleware answered an RPC before the handler chain finished (it returned an envelope or threw without waiting for `next()`), and the chain failed later.',
		consequence: 'The client already has the middleware\'s answer and never sees this failure. Work the handler did before failing may be partly applied. The `onError` option is not called for this failure.',
		automaticRecovery: 'None. Shutdown drain tracks the still-running chain until it settles; the failure is reported only through this event.',
		nextAction: 'Make middleware await `next()` before answering, or make the handler safe to stop part-way. Look into the error name and code logged with the path.'
	}),
	'rpc.execution.non-live-error': Object.freeze({
		cause: 'A text, batch or stream RPC handler, guard, or middleware throws something that is not a LiveError.',
		consequence: 'The call fails with INTERNAL_ERROR and a generic message plus the request id; the raw error stays on the server. A stream subscribe made by that call is rolled back.',
		automaticRecovery: 'None on the server. The `onError` option, if set, receives the error. Retrying is up to the client.',
		nextAction: 'Use the path, requestId and error to fix the bug. Throw a LiveError with a specific code for expected failures such as validation or missing records.'
	}),
	'middleware.registered.late': Object.freeze({
		cause: 'A call loaded a live module for the first time, and `live.middleware()` ran while it loaded. The Vite plugin loads a live module that calls it before the first call, but it does not see the call in a file that a live module imports. Reported once per worker.',
		consequence: 'All calls since the start ran without this middleware. When it is a login check, visitors without a session were served.',
		automaticRecovery: 'The middleware runs for every call from now on.',
		nextAction: 'Call `live.middleware()` in `src/hooks.ws.js`, or in a file that it imports.'
	}),
	'rpc.middleware.next-after-answer': Object.freeze({
		cause: 'A middleware calls `next()` after the RPC already has an answer, for example from a timer or after returning its own envelope.',
		consequence: 'The rest of the chain does not run: inner middleware, guard and handler are skipped for that late call, and that `next()` returns a rejected promise. The client keeps the answer it already got.',
		automaticRecovery: 'None needed. The late `next()` is refused so the handler cannot run twice or after the answer.',
		nextAction: 'Fix the middleware at the logged path so it calls `next()` once, before deciding the answer, and does not defer it.'
	}),
	'rpc.guard.not-a-function': Object.freeze({
		cause: 'The live module named by the `module` attribute exports a `_guard` that is not a function: an options object, a promise, or `undefined` from a misspelled name of `import * as guards`.',
		consequence: 'Every call, subscribe, upload and `.load()` of the module is refused with UNAUTHENTICATED or FORBIDDEN. Other modules are not affected.',
		automaticRecovery: 'None. The module stays closed until it exports a function.',
		nextAction: 'Export a function, for example `export const _guard = guard({ authenticated: true })`, or remove the export if everybody may call the module.'
	}),
	'rpc.guard.value-refused': Object.freeze({
		cause: 'The guard named by the `guard` attribute returned `false`, `null`, `0`, an empty string or `NaN`. Emitted only in development, once per guard.',
		consequence: 'The caller is refused with UNAUTHENTICATED or FORBIDDEN, as if the guard had thrown.',
		automaticRecovery: 'None needed when the guard is a check. Every call runs the guard again.',
		nextAction: 'Nothing to do if the refusal is intended. If the guard only fills `ctx` or throws, put braces around its body so it returns nothing.'
	}),
	'rpc.guard.value-admitted': Object.freeze({
		cause: 'The guard named by the `guard` attribute returned a truthy value other than `true`. The `returned` attribute gives its type. Emitted only in development, once per guard.',
		consequence: 'The caller is admitted.',
		automaticRecovery: 'None needed. Every call runs the guard again.',
		nextAction: 'Check that the value means "allowed": a truthy string or object such as `{ read: false }` admits. Return a boolean, or put braces around the body of a guard that only fills `ctx`.'
	}),
	'rpc.path.not-found': Object.freeze({
		cause: 'A text, batch, binary or upload call names a path with no registered live function. Emitted only in development.',
		consequence: 'The call is refused with NOT_FOUND, or with FORBIDDEN or UNAUTHENTICATED under `maskNotFound`. Metrics record it under a bounded unknown label.',
		automaticRecovery: 'None. The call is answered with the refusal and not retried.',
		nextAction: 'Check that the client and server builds match and that the module exporting the function is registered. Look for typos in the path or a renamed export.'
	}),
	'push.identity.refused': Object.freeze({
		cause: 'The user id or session id of a new connection, read by `configurePush({ identify, sessionIdentify })` or by default from `user_id` / `userId` and `session_id` / `sessionId`, cannot be used: it is longer than 256 characters, contains a control character, a double quote or a backslash, or is a boolean, an array or another value without a text form.',
		consequence: 'The connection is closed with WebSocket code 1008, because `live.push`, `live.revoke` and `live.forget` could never name it. Clients do not retry this code.',
		automaticRecovery: 'None. The next page load is refused again while the id stays the same. The report repeats at most once a minute for each field.',
		nextAction: 'Read the `field` and `rule` attributes. Return a usable id from `upgrade()`, for example `CORP/alice` instead of `CORP\\alice`, or configure `identify` / `sessionIdentify` to map it.'
	}),
	'rpc.path.wrong-kind': Object.freeze({
		cause: 'A plain JSON call names an upload or a binary endpoint while `maskNotFound` is on. Emitted only in development.',
		consequence: 'The handler does not run. The caller gets FORBIDDEN or UNAUTHENTICATED, as for an unknown path. With `maskNotFound: false` it gets INVALID_REQUEST with the reason instead.',
		automaticRecovery: 'None. The call is answered with the refusal and not retried.',
		nextAction: 'Call the endpoint through its generated client function. If that function is a plain call, declare `live.upload(...)` or `live.binary(...)` in the live module that exports it; the build warns about such an export.'
	}),
	'revocation.transport.subscribe-failed': Object.freeze({
		cause: 'The cross-instance revocation transport passed to `configureRevocation({ transport })` or `realtime({ revocation: { transport } })` rejected its `subscribe()` promise.',
		consequence: 'This worker still closes locally initiated revocations and same-process cluster worker broadcasts, but revocation commands published by peer processes will not reach this worker until the transport subscription is restored.',
		automaticRecovery: 'None. The rejected subscription is not retried automatically.',
		nextAction: 'Inspect the transport backend (Redis, Postgres, or custom pub/sub connectivity and permissions) from the logged error, then re-subscribe or call `configureRevocation({ transport })` once the backend recovers.'
	}),
	'rpc.response.large': Object.freeze({
		cause: 'An RPC response carries an array of more than 5000 items or a string longer than 800000 characters. This is a development-only size estimate.',
		consequence: 'The response is still sent unchanged; this check does not block or trim it. A payload that large risks exceeding the configured `maxPayloadLength` and slows clients.',
		automaticRecovery: 'None needed; the warning does not change delivery.',
		nextAction: 'Paginate, stream, or trim the response. If it is legitimately large, raise the adapter `maxPayloadLength` on purpose.'
	}),
	'rpc.response.undelivered': Object.freeze({
		cause: 'The connection has no room for the rows of a stream, because too much waits in its send buffer (`maxBackpressure`), or more responses of calls wait for it than the server keeps, or the transport throws because the socket closed mid-call or refused the correlation id. Emitted only in development; responses that cannot be serialized as JSON emit `rpc.response.unserializable` instead.',
		consequence: 'The client does not get the response. Without room for it, the client is told once the connection takes data again: a stream with OVERLOADED, a call that ran with TIMEOUT. Otherwise the call rejects on disconnect or timeout. Delivery metrics record the outcome.',
		automaticRecovery: 'A stream asks again. None for the response of a call.',
		nextAction: 'Usually a normal disconnect during a call. If it is frequent, check for slow consumers, oversized responses, and the backpressure and delivery metrics.'
	}),
	'rpc.response.unserializable': Object.freeze({
		cause: 'An RPC, stream loader, binary RPC or upload handler returned a value that JSON cannot represent, such as a BigInt, a circular reference or an object whose `toJSON` throws.',
		consequence: 'The affected call is answered with INTERNAL_ERROR and its request id instead of hanging until timeout; sibling calls and streams in the same batch keep their results. A stream whose answer was replaced gives up its topic membership so later publishes do not reach the socket for it. The `onError` option, if set, receives the path and serialization error. The value itself is never logged.',
		automaticRecovery: 'None on the server. The caller receives INTERNAL_ERROR immediately; in development the `location` attribute names the first failing position in the response.',
		nextAction: 'Convert BigInt values to strings or numbers, break circular references, or fix throwing `toJSON` methods in the handler, loader or transform named by `path`.'
	}),
	'rpc.schema.migration-missing': Object.freeze({
		cause: 'A versioned response is migrated from an older client schema version, and no migration function exists for one version step. Emitted only in development.',
		consequence: 'That step is skipped; the data goes through unchanged for it and later steps still run. The client may get data in a shape its version does not expect.',
		automaticRecovery: 'None. The missing step is skipped every time.',
		nextAction: 'Add a migration function for each version step from the oldest supported client version to the current one. The logged fromVersion and toVersion name the gap.'
	}),
	'rpc.volatile.unmarked': Object.freeze({
		cause: 'A fire-and-forget call (no id, from `fireAndForget`) reaches a handler not wrapped in `live.volatile()`. Emitted only in development, once per path, for a bounded number of paths.',
		consequence: 'The handler still runs with the full chain, but no response is sent. Its return value and any error never reach the client; server-side failure events still fire.',
		automaticRecovery: 'None. Later fire-and-forget calls to the same path run the same way without another warning.',
		nextAction: 'Wrap the handler in `live.volatile()` if fire-and-forget is intended. Otherwise change the client to a normal call so it gets the result and errors.'
	}),
	'shutdown.drain.timed-out': Object.freeze({
		cause: 'During graceful shutdown, tracked in-flight work (RPCs and other tracked handlers) is still running when the drain budget ends: the largest `onShutdown` `drainMs`, default 5000 ms.',
		consequence: 'Teardown goes ahead with work still running; `remaining` gives the count. Those calls may be cut off and their responses lost. New calls have already been refused with UNAVAILABLE.',
		automaticRecovery: 'None. `onShutdown` handlers still run and receive the drain outcome; the adapter `SHUTDOWN_TIMEOUT` is the hard cap.',
		nextAction: 'Find long-running handlers, or raise `drainMs` while keeping it below the adapter shutdown timeout. Make interrupted work safe to retry, for example with `live.idempotent`.'
	}),
	'signal.subscription.failed': Object.freeze({
		cause: 'The sharded Redis bus rejected a signal subscription change. The operation attribute identifies `follow` or `unfollow`.',
		consequence: 'After a failed follow, local signals still work but the socket cannot rely on signals from other workers. A failed unfollow can leave an unused shard subscription.',
		automaticRecovery: 'Realtime does not retry the operation. A new connection can subscribe again. Deactivating the bus clears its subscriptions.',
		nextAction: 'Check Redis connectivity, bus activation, the topic limit and your shardKey function. After fixing a failed follow, call `enableSignals(ws)` again on the open connection.'
	}),
	'smooth.command.frame-refused': Object.freeze({
		cause: 'A client sent a binary smooth command frame that the server will not run. The `reason` attribute says why: `target` (invalid destination or room arity, with omitted room accepted for zero-argument topics), `handler` (the destination is not a smooth command handler), `connection` (the connection did not run the open hook or it belongs to a previous hook generation), `options` (the realtime configuration did not declare a message hook with a binary policy), `depth` (the command exceeds the JSON envelope depth limit) or `platform` (the configured transform threw or returned no platform).',
		consequence: 'Nothing runs for the frame and the client gets no answer, the same as for a refused fire-and-forget call. The event is emitted at most once a minute per reason per process; `refused` counts the frames refused for that reason since its previous event.',
		automaticRecovery: 'None needed. The shipped client binds only command handlers with the declared room arguments and sends its JSON sync before its first binary command, so it never meets these refusals; later frames are judged one by one.',
		nextAction: 'For `connection` or `options`, check that `open` and `message` come from the same realtime configuration. Pass the fixed `createMessage(options)` as its `message` option for binary commands, or keep the generated view on JSON. Reconnect after a development hook reload. For `platform`, check the configured platform transform.'
	}),
	'publish.order.unrelayed': Object.freeze({
		cause: 'With `CLUSTER_WORKERS` above 1, a stream with `merge: \'set\'`, or with `merge: \'crud\'` and no `rowVersion`, was declared. A `live.flag` is a `set` stream. Events of two workers can reach a page in another order than they were published, and in these streams the last one stays. A bus alone does not change that.',
		consequence: 'If two workers change the same value at the same moment, some pages keep the older one until they load the stream again. Nothing is wrong while each value changes in one place at a time.',
		automaticRecovery: 'None. Each worker reports this once, for the first such stream. The next event for the value or a reconnect puts the page right.',
		nextAction: 'Set `rowVersion` to a number that only grows, make a value a row of a `crud` stream with one entry, and publish each save as `created`. The guide on [several workers](clustering.md#two-workers-at-the-same-moment) shows it and says what to do about deletes. Nothing is to be done if only one worker changes each value, or if the stream is a flag and the workers have a bus and share a replay store.'
	}),
	'publish.sequence.unrelayed': Object.freeze({
		cause: 'With `CLUSTER_WORKERS` above 1, an application published with `{ seq: number }` or `{ seq: true }`, or a replay store is set, and there is no `realtime({ bus })` or the workers do not share the store. Several workers publish at the same time, and the relay between them keeps no common order.',
		consequence: 'Every page gets every event, without its number. A page that was offline loads its stream again. It does not ask the replay store or `delta.fromSeq` for what it missed.',
		automaticRecovery: 'None needed for the data. Each worker reports this once.',
		nextAction: 'Pass a Redis bus to `realtime({ bus })` and set `platform.replay` to a store in Redis or PostgreSQL. `{ seq: true }` asks for the counter of one worker, which nobody else shares, so publish with a number of your own instead. An application that sends each event to every worker by itself passes `{ seq, relay: false }` there. If loading the stream again is fine, remove the number or the store.'
	}),
	'publish.deferred.failed': Object.freeze({
		cause: 'A publish failed in a step that runs after its call has returned: the microtask that sends the events of `ctx.publish`, the timer of `ctx.publishThrottled` or `ctx.publishDebounced`, the end of a `ctx.batch(fn)` collector, or an `onCommit` hook. Names that no frame can carry are refused inside the call, so this usually means that the data has no JSON form (a BigInt, circular reference, function, symbol or throwing `toJSON`), that the platform or a bus refused the events, or that an `onCommit` hook threw.',
		consequence: 'The `failed` events of that step were not sent, and the other events of the same step were. The `lane` attribute names the step: `microtask`, `throttle`, `debounce`, `batch` or `onCommit`. For `onCommit` the event was sent and only the hook failed.',
		automaticRecovery: 'None. A failed event is not sent again.',
		nextAction: 'Ensure published data has a JSON form, and check `toJSON` methods and commit hooks. When a bus refused the events, check its size and queue limits.'
	}),
	'reactive.watcher.failed': Object.freeze({
		cause: 'A server-side watcher of a published event threw after the event was sent: usually a reducer of `live.aggregate` that cannot read the event data, or an aggregate output the platform cannot send.',
		consequence: 'The publish succeeded, and subscribers and the other servers received the event. An aggregate whose reducer threw did not count it in any field. Other aggregates, effects and derived streams still ran. `onError` receives the error of an aggregate with the kind `aggregate` and its export path.',
		automaticRecovery: 'The next event runs the watchers again.',
		nextAction: 'Let reducers accept any data a handler can publish, and check that an aggregate privacy strategy has its `privacySecret`.'
	}),
	'shutdown.work.unfinished': Object.freeze({
		cause: 'The server stopped, and `drainMs` ended before an effect, an outbound webhook, a derived stream or the replay buffer had finished the calls that its handlers had started. The attributes give the `kind`, the export path and the number of `calls`; `replay` stands for writes that the buffer has not answered and has no path. One event is sent for each.',
		consequence: 'These calls are cut off or never start when the process exits. The published events themselves were delivered, except those in unanswered replay writes, which may be missing for clients.',
		automaticRecovery: 'None. The work is not kept anywhere.',
		nextAction: 'Raise `drainMs` if the calls need more time, and keep it below the `SHUTDOWN_TIMEOUT` of the adapter. Give slow requests a timeout. Move work that must not be lost to a durable task.'
	}),
	'stream.observer.failed': Object.freeze({
		cause: 'An onSubscribe or onUnsubscribe observer threw or rejected.',
		consequence: 'Subscription handling continues. Application observer state may be out of date.',
		automaticRecovery: 'The hook is not retried. Later attaches and releases run their own hooks.',
		nextAction: 'Check the hook attribute, reconcile application demand and handle failures inside the observer.'
	}),
	'testing.subscribe.hook-failed': Object.freeze({
		cause: 'A `subscribe` or `subscribeBatch` hook passed to `createTestEnv({ hooks })` threw or rejected, or reading an entry from the `subscribeBatch` result threw.',
		consequence: 'The test subscribe fails closed with INTERNAL_ERROR and the stream loader does not run.',
		automaticRecovery: 'None. The test hook is invoked again on the next subscribe attempt.',
		nextAction: 'Inspect the `hook`, `phase`, and `errorName` attributes and fix the throwing gate or return a boolean or string denial reason explicitly.'
	}),
	'topic-broadcast.registration.failed': Object.freeze({
		cause: 'Reading `platform.topicBroadcast` or registering its request handler threw after initialization or when a visitor connected.',
		consequence: 'Visitors stay connected, but this worker can miss topic requests from other workers until registration succeeds. A lasting failure is reported once.',
		automaticRecovery: 'The next Realtime connection or outgoing topic broadcast tries to register the handler again.',
		nextAction: 'Check the coordinator and its Redis client. Assign the coordinator before `hooks.init(ctx)` or `setCronPlatform(platform)` to surface registration errors during startup.'
	}),
	'upload.execution.failed': Object.freeze({
		cause: 'A `live.upload` handler, its guard, `beforeExecute`, or a middleware throws something that is not a LiveError, including a middleware that returns without calling `next()` or a failure envelope.',
		consequence: 'The upload fails. The client gets INTERNAL_ERROR with a generic message, queued chunk bytes are released, and the upload stream is aborted. The `onError` option, if set, receives the error.',
		automaticRecovery: 'None. The upload is not resumed or retried by the server.',
		nextAction: 'Fix the handler or middleware at the logged path. Throw a LiveError with a specific code for expected refusals; the client must retry the upload itself.'
	}),
	'upload.middleware.next-after-answer': Object.freeze({
		cause: 'A middleware calls `next()` after the server already answered the upload. It is not emitted when the client ended the upload by cancelling.',
		consequence: 'The rest of the chain does not run: inner middleware, guard and handler are skipped for that late call, and that `next()` returns a rejected promise. The client keeps the answer it already got.',
		automaticRecovery: 'None needed. The late `next()` is refused so the handler cannot run after the answer.',
		nextAction: 'Fix the middleware at the logged path so it calls `next()` once, before deciding the answer, and does not defer it.'
	}),
	'webhook.verify.no-event': Object.freeze({
		cause: 'The `verify` function of a `live.webhook` returned `undefined`. Either it only checks and returns nothing, or it returns early for a request it does not accept.',
		consequence: 'The request is answered with 400. `transform` does not run and nothing is published.',
		automaticRecovery: 'None. Every such request is refused. The report appears once for each webhook.',
		nextAction: 'Return the verified event, or `true` when `transform` does not need it. After a verifier that returns nothing, such as `svix` 2.2.0 and later, add `return JSON.parse(body)`. Throw to reject.'
	}),
	'webhook.admission.denied': Object.freeze({
		cause: 'The configured webhook admission gate refused a first attempt for a destination address. The webhookId attribute identifies the registration.',
		consequence: 'The receiver saw no request. The webhook reports zero attempts, and svelte_realtime_webhook_admission_denied_total counts the refusal. A configured dead-letter store retains the event. Without a store the event is dropped.',
		automaticRecovery: 'Later deliveries and dead-letter replays check the gate again. Replaying a refused record leaves it in the store until delivery succeeds.',
		nextAction: 'Check the destination allowance and recent traffic. Replay retained events with replayDeadLetter() once the gate admits them.'
	}),
	'webhook.leader.taken-over': Object.freeze({
		cause: 'A worker that had left events of an outbound webhook to the leader has become the leader itself, for example because the previous leader stopped or lost Redis. Reported with the first such event after the change.',
		consequence: 'Outbound webhooks for events published while no worker led were not sent. They have no retry, no `onFailure` call and no dead letter.',
		automaticRecovery: 'This worker sends the webhooks from now on.',
		nextAction: 'After a crash or a Redis outage, compare the receiver with your own records for the time without a leader. Stop the leader in `onShutdown` and set a shorter lease to make that time shorter. Enqueue a durable task for events that must arrive.'
	}),
	'webhook.dead-letter.key-unavailable': Object.freeze({
		cause: 'An outbound webhook delivery failed and its idempotency key could not be determined for the dead-letter capture: the `idempotencyKey` callback threw or did not settle within `callbackTimeoutMs` (default 10 seconds). The `webhookId` attribute names the webhook.',
		consequence: 'The failed event is captured once without a key. If that single write fails, the event is lost and `webhook.dead-letter.persist-failed` follows; a repeated capture of the same delivery is not merged with it.',
		automaticRecovery: 'None for this capture. Later deliveries compute their key again.',
		nextAction: 'Make the `idempotencyKey` callback return promptly and without throwing, for example by deriving it from the event data alone.'
	}),
	'webhook.dead-letter.persist-failed': Object.freeze({
		cause: 'An outbound webhook delivery has already failed, and the configured dead-letter store throws or rejects on every attempt to add the failed record, or 1000 dead-letter writes are already in flight in this process (a store that stopped answering), so the record is not written at all.',
		consequence: 'The record was the only replay copy, so this webhook event is lost for good. The `svelte_realtime_webhook_dead_letter_failures_total` counter goes up.',
		automaticRecovery: 'A keyed write to a store that declares `keyedAdd` is repeated twice, after 100 ms and 500 ms, before this event fires; the key keeps a write that landed without a reply from being stored twice. An unkeyed write, and a write the store refuses by throwing at once, is made once. Writes run after the delivery has given its slot back, so a slow store never holds up deliveries.',
		nextAction: 'Check the dead-letter store backend (connection, capacity, permissions). Alert on the failure counter. Rebuild lost events from your own source data if they matter.'
	}),
	'webhook.delivery.overflow': Object.freeze({
		cause: 'An outbound webhook receives a publish while `maxConcurrent` deliveries are in flight and `maxQueued` more events are waiting. The `webhookId` attribute names the registration.',
		consequence: 'That event and every event that arrives while the queue is full are not sent. Each one goes to `onFailure` with code `OVERLOADED` and attempts 0 and counts in `svelte_realtime_background_total` with result `rejected`; none is written to the dead-letter store, whose capacity stays with the deliveries that failed. This event comes once per overflow episode.',
		automaticRecovery: 'The webhook takes new events again as soon as its queue has room. Once the queue is back to half of `maxQueued`, a `webhook.delivery.overflow.ended` info event reports how many the episode rejected, and the next overflow starts a new episode.',
		nextAction: 'Check the endpoint latency and health. Replay dead-lettered events with `replayDeadLetter()` once it recovers, and raise `maxConcurrent` or `maxQueued` only if the endpoint can take the load.'
	}),
	'webhook.delivery.failed': Object.freeze({
		cause: 'An outbound webhook uses up its delivery policy (retries, budget, or open breaker), or is blocked by the SSRF gate, a payload limit, or a redirect.',
		consequence: 'The event did not reach the endpoint. `onFailure`, or the global `onError` if there is none, is called. With the dead-letter queue enabled the event is kept; otherwise it is dropped.',
		automaticRecovery: 'None after this point. Dead-lettered events stay until replayed through `replayDeadLetter()` or the admin plane.',
		nextAction: 'Check endpoint health and the logged error and attempts. Once it recovers, replay with `replayDeadLetter()`. Enable `webhooks: { deadLetter: true }` if events must not be lost.'
	})
});
