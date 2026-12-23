/**
 * Test utilities for svelte-realtime.
 * Provides mock WebSocket connections and helpers for testing live functions
 * without a real WebSocket server.
 */

import { LiveError, type LiveContext, type RealtimeHooks, type RegisteredUser } from './server.js';
import type { WebSocket } from './adapter-types.js';

/**
 * Create a test environment for testing live functions.
 *
 * @param options - Optional configuration
 *
 * @example
 * ```js
 * import { createTestEnv } from 'svelte-realtime/testing';
 * import * as chat from './src/live/chat.js';
 *
 * const env = createTestEnv();
 * env.register('chat', chat);
 *
 * const alice = env.connect({ id: 'alice', name: 'Alice' });
 * const result = await alice.call('chat/sendMessage', 'Hello!');
 * ```
 */
export function createTestEnv(options?: {
	dev?: boolean;
	/** Subscribe exports from hooks.ws or realtime(). An explicit empty object models missing exports. */
	hooks?: Partial<Record<keyof RealtimeHooks, unknown>> & {
		unsubscribe?: RealtimeHooks['unsubscribe'];
		subscribe?: (...args: Parameters<RealtimeHooks['subscribe']>) => boolean | string | null | void | Promise<boolean | string | null | void>;
		subscribeBatch?: (...args: Parameters<NonNullable<RealtimeHooks['subscribeBatch']>>) => Record<string, boolean | string | null | undefined> | null | void | Promise<Record<string, boolean | string | null | undefined> | null | void>;
	};
	chaos?: { dropRate?: number; seed?: string } | null;
}): TestEnv;

/**
 * Test context returned by `createTestContext()`. Assignable to `LiveContext`
 * while also allowing zero-argument calls on no-op test helpers (`throttle()`,
 * `debounce()`, `publishThrottled()`, `publishDebounced()`, `signal()`,
 * `shed()`, `skip()`).
 */
export interface TestContext<UserData = RegisteredUser> extends Omit<LiveContext<UserData>, 'platform' | 'requestId' | 'batch' | 'throttle' | 'debounce' | 'publishThrottled' | 'publishDebounced' | 'signal' | 'shed' | 'skip'> {
	platform: any;
	requestId: string;
	batch(messages: Iterable<{ topic: string; event: string; data?: any; options?: any }>): void;
	batch<T>(fn: (ctx: this) => T): T;
	publishThrottled(topic?: string, event?: string, data?: any, ms?: number): void;
	publishDebounced(topic?: string, event?: string, data?: any, ms?: number): void;
	throttle(topic?: string, event?: string, data?: any, ms?: number): void;
	debounce(topic?: string, event?: string, data?: any, ms?: number): void;
	signal(userId?: string, event?: string, data?: any): boolean;
	shed(className?: string): boolean;
	skip(key?: string, ms?: number): boolean;
}

/**
 * Build a `ctx`-shaped object for direct unit tests of guards, predicates,
 * or any function that takes `ctx` and synchronously returns a value.
 * Publishing defaults to a no-op. Batches validate lists and run collectors
 * as in a production context.
 *
 * For full publish/subscribe round-trips, prefer `createTestEnv()`.
 *
 * @param options - Optional fields to override on the returned ctx
 *
 * @example
 * ```js
 * import { createTestContext } from 'svelte-realtime/testing';
 *
 * const adminOnly = (ctx) => ctx.user?.role === 'admin';
 * expect(adminOnly(createTestContext({ user: { role: 'admin' } }))).toBe(true);
 * expect(adminOnly(createTestContext())).toBe(false);
 * ```
 */
export function createTestContext<UserData = RegisteredUser>(options?: {
	user?: NoInfer<UserData> | null;
	ws?: WebSocket<NoInfer<UserData>> | null;
	platform?: any;
	tenantId?: string | null;
	connectionId?: string;
	requestId?: string;
	traceContext?: import('./server.js').OperationTraceContext | null;
	cursor?: any;
	/** Build a background re-run context, as middleware sees it on a stream reload or derived recompute. */
	rerun?: 'invalidateOn' | 'staleAfterMs' | 'derived' | null;
	/** The signal `ctx.abortSignal` returns; pass an `AbortController`'s signal to test cancellation. Defaults to one that never fires. */
	abortSignal?: AbortSignal;
}): TestContext<UserData>;

/**
 * Assert that a promise rejects with a `LiveError` of the expected code.
 * Default expected code is `'FORBIDDEN'` (the code thrown by failing guards).
 * Returns the rejected error so further assertions can be made on it.
 *
 * @param promise - A promise expected to reject (typically `client.call(...)` or a stream open).
 * @param expectedCode - The error code to assert. Defaults to `'FORBIDDEN'`.
 *
 * @example
 * ```js
 * await expectGuardRejects(client.call('admin/destroyAll'));
 * await expectGuardRejects(client.call('admin/destroyAll'), 'UNAUTHENTICATED');
 *
 * const err = await expectGuardRejects(client.call('foo'));
 * expect(err.message).toBe('Custom denial');
 * ```
 */
export function expectGuardRejects(
	promise: Promise<any>,
	expectedCode?: string
): Promise<LiveError>;

/**
 * Record a response under a ref for later deterministic replay: capture a
 * real handler/service response once (from a live run, an integration test,
 * or by hand) and unit-test against it without the flaky/expensive source.
 * The response must be JSON-serializable (wire responses always are).
 */
export function recordResponse(ref: string, response: any): void;

/**
 * Replay a recorded response - a fresh deep copy per call, so one test
 * mutating the value never contaminates another. Throws on an unknown ref
 * (a typo'd fixture name fails loudly, not as `undefined`).
 */
export function replayResponse(ref: string): any;

/** Drop recorded responses (all, or one ref). Call from afterEach when fixtures should not leak across tests. */
export function clearRecordedResponses(ref?: string): void;

/**
 * Test environment returned by `createTestEnv()`.
 */
export interface TestEnv {
	/**
	 * Register a module's exports into the live function registry.
	 * @param moduleName - Module name (e.g. 'chat')
	 * @param moduleExports - The module's exports object
	 */
	register(moduleName: string, moduleExports: Record<string, any>): void;

	/**
	 * Create a fake connected user. Without data, or with `null`, it is a guest,
	 * as after an `upgrade()` that returned `{}`.
	 * @param userData - User data (the object that upgrade() returns)
	 */
	connect(userData?: RegisteredUser | null): TestClient;

	/**
	 * @deprecated This method does nothing. Install fake timers with vi.useFakeTimers()
	 * before creating the environment, then call vi.advanceTimersByTime(ms).
	 */
	tick(ms?: number): void;

	/**
	 * Clear local subscriptions and remove this environment's registrations.
	 * Other live environments keep their handlers. Registering another module,
	 * connecting, sending a new client request, or publishing through
	 * `env.platform` restores the registrations, except cron jobs. Calls that
	 * are still running finish.
	 */
	cleanup(): void;

	/** The mock platform object. */
	platform: any;

	/** Chaos harness for fault-injection testing. See `TestChaos`. */
	chaos: TestChaos;
}

/**
 * Chaos harness exposed on `env.chaos`. Lets tests inject `platform.publish`
 * drops at a configurable rate, optionally seeded for deterministic replay.
 *
 * Currently models the `drop-outbound` scenario only - pub/sub events are
 * dropped at the platform layer so subscribers receive nothing for the
 * dropped frame. RPC replies (`platform.send`) are never dropped because
 * timing them out would just hang test code.
 *
 * @example
 * ```js
 * const env = createTestEnv({ chaos: { dropRate: 0.5, seed: 'rep-1234' } });
 *
 * // Or runtime control:
 * env.chaos.set({ dropRate: 1.0 });
 * env.platform.publish('items', 'created', { id: 1 });
 * expect(env.chaos.dropped).toBe(1);
 *
 * env.chaos.disable();
 * env.platform.publish('items', 'created', { id: 1 });
 * // ... subscribers receive this one.
 * ```
 */
export interface TestChaos {
	/**
	 * Apply (or replace) the chaos config. Pass `null` to disable.
	 * @param config - `{ dropRate?: number, seed?: string }` or `null`
	 */
	set(config: { dropRate?: number; seed?: string } | null): void;

	/** Equivalent to `set(null)`. */
	disable(): void;

	/** Current chaos config, or `null` if disabled. */
	readonly config: { dropRate: number; seed: string | null } | null;

	/** Count of `platform.publish` calls dropped by chaos since the last reset. */
	readonly dropped: number;

	/** Reset the `dropped` counter. Does not change the active config. */
	resetCounter(): void;
}

/**
 * A fake connected client for testing.
 */
export interface TestClient {
	/**
	 * This socket's own user data, copied from what was passed to
	 * `connect()` as the adapter copies upgrade data per socket. Change it to
	 * change the connection's identity in place.
	 */
	userData: any;
	/**
	 * Call a live() function.
	 * @param path - RPC path (e.g. 'chat/sendMessage')
	 * @param args - Arguments to pass
	 */
	call(path: string, ...args: any[]): Promise<any>;

	/**
	 * Subscribe to a live.stream().
	 * @param path - Stream path (e.g. 'chat/messages')
	 * @param args - Arguments to pass
	 */
	subscribe(path: string, ...args: any[]): TestStream;

	/**
	 * Call a live.binary() function.
	 * @param path - RPC path
	 * @param buffer - Binary data
	 * @param args - Additional JSON arguments
	 */
	binary(path: string, buffer: ArrayBuffer | ArrayBufferView, ...args: any[]): Promise<any>;

	/**
	 * Stream an upload to a live.upload() endpoint using the credit-mode upload wire protocol.
	 * @param path - Upload path (e.g. 'files/avatar')
	 * @param source - Payload bytes, Blob, ReadableStream, AsyncIterable, or string
	 * @param args - Additional JSON arguments
	 */
	upload(
		path: string,
		source: Uint8Array | ArrayBuffer | ArrayBufferView | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | string,
		...args: any[]
	): Promise<any>;

	/**
	 * Deliver an encoded client frame (JSON text bytes, a binary RPC frame,
	 * or an upload chunk / control frame) through the real server
	 * dispatcher. With `onMessage`, this bridges a hand-written wire client,
	 * or the real browser client behind a mocked transport, to the server.
	 * @param data - The frame bytes exactly as a WebSocket would carry them
	 */
	sendRaw(data: ArrayBuffer): void;

	/**
	 * Observe every message the server sends to this connection directly
	 * (RPC responses on `__rpc`, upload responses and credits on `__upload`,
	 * system notices). Topic publishes are not included.
	 * @returns Unsubscribe function
	 */
	onMessage(listener: (message: { topic: string; event: string; data: any }) => void): () => void;

	/** Simulate disconnection. */
	disconnect(): void;

	/** Simulate reconnection. */
	reconnect(): void;
}

/**
 * A test stream subscription.
 */
export interface TestStream {
	/** The latest value from the stream. */
	readonly value: any;
	/** Error if the stream failed. */
	readonly error: any;
	/** The topic the stream is subscribed to. */
	readonly topic: string | null;
	/** All pub/sub events received. */
	readonly events: Array<{ event: string; data: any }>;
	/** Whether more pages are available (pagination). */
	readonly hasMore: boolean;
	/**
	 * Wait for a value matching a predicate.
	 * @param predicate - Function that returns true when the desired value is found
	 * @param timeout - Maximum wait time in ms (default: 5000)
	 */
	waitFor(predicate: (value: any) => boolean, timeout?: number): Promise<any>;
	/**
	 * Simulate a server-side publish on this stream's topic. Equivalent to
	 * calling `env.platform.publish(stream.topic, event, data)`, but
	 * discoverable on the stream return where the test is already focused.
	 * Throws if the stream's topic is not yet known (await the initial
	 * subscribe before calling).
	 *
	 * @param event - Pub/sub event name (e.g. 'created', 'updated')
	 * @param data - Event payload
	 */
	simulatePublish(event: string, data: any): void;
}
