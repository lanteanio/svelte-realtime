/// <reference path="./optional-adapters.d.ts" />
import type { Register } from './server.js';
import type { RequestEvent } from '@sveltejs/kit';

type Providers<User> = {
	'svelte-adapter-uws': {
		platform: import('svelte-adapter-uws').Platform;
		socket: import('svelte-adapter-uws').WebSocket<User>;
		contract: import('svelte-adapter-uws/platform-contract').PlatformContract;
		admission: import('svelte-adapter-uws/plugins/webhooks').WebhookAdmission;
		budget: import('svelte-adapter-uws/plugins/webhooks').RetryBudget;
		breaker: import('svelte-adapter-uws/plugins/webhooks').WebhookBreaker;
	};
	'svelte-adapter-ws': {
		platform: import('svelte-adapter-ws').Platform;
		socket: import('svelte-adapter-ws').WebSocket<User>;
		contract: import('svelte-adapter-ws/platform-contract').PlatformContract;
		admission: import('svelte-adapter-ws/plugins/webhooks').WebhookAdmission;
		budget: import('svelte-adapter-ws/plugins/webhooks').RetryBudget;
		breaker: import('svelte-adapter-ws/plugins/webhooks').WebhookBreaker;
	};
	'svelte-adapter-bunserve': {
		platform: import('svelte-adapter-bunserve').Platform;
		socket: import('svelte-adapter-bunserve').WebSocket<User>;
		contract: import('svelte-adapter-bunserve/platform-contract').PlatformContract;
		admission: import('svelte-adapter-bunserve/plugins/webhooks').WebhookAdmission;
		budget: import('svelte-adapter-bunserve/plugins/webhooks').RetryBudget;
		breaker: import('svelte-adapter-bunserve/plugins/webhooks').WebhookBreaker;
	};
};

// A Vite build selects the runtime. In a separate typecheck, prefer the
// application's provider declaration and otherwise expose the common API.
type Adapters = Providers<unknown>;
type Installed = { [K in keyof Adapters]: Adapters[K]['platform'] extends never ? never : K }[keyof Adapters];
type AppPlatform = NonNullable<RequestEvent['platform']>;
type Matching = { [K in Installed]: AppPlatform extends Adapters[K]['platform'] ? K : never }[Installed];
// A richer platform may also satisfy a smaller adapter's structural API.
type Exact = { [K in Matching]: Adapters[K]['platform'] extends AppPlatform ? K : never }[Matching];
type Selected = Register extends { adapter: infer Name extends Installed }
	? Name
	: [Matching] extends [never] ? Installed
	: [Exact] extends [never] ? Matching : Exact;
type Provider = Adapters[Selected];

export type Platform = Provider['platform'];
export type WebSocket<User> = Providers<User>[Selected]['socket'];
export type PlatformContract = Provider['contract'];
export type WebhookAdmission = Provider['admission'];
export type RetryBudget = Provider['budget'];
export type WebhookBreaker = Provider['breaker'];

// When several adapters remain possible, a union of their send methods
// would demand a socket implementing every transport at once. The operation
// supplies a matched pair. Preserve the rest of each method's signature.
type Single = { [K in Selected]: [Selected] extends [K] ? K : never }[Selected];
type WithSocket<K, F> = F extends (socket: infer S, ...args: infer A) => infer R
	? S extends { getUserData(): unknown }
		? K extends 'request'
			? <Reply = unknown>(socket: WebSocket<unknown>, ...args: A) => Promise<Reply>
			: (socket: WebSocket<unknown>, ...args: A) => R
		: F
	: F;
export type OperationPlatform = [Single] extends [never]
	? { [K in keyof Platform]: WithSocket<K, Platform[K]> }
	: Platform;
