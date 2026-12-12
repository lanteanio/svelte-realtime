// TypeScript tries a pattern module only after real package resolution fails.
// An absent peer contributes no members to the provider unions. Keep the
// patterns specific to these entry points so other imports still fail normally.
declare module '*svelte-adapter-uws' {
	export type Platform = never;
	export type WebSocket<User> = never;
}
declare module '*svelte-adapter-ws' {
	export type Platform = never;
	export type WebSocket<User> = never;
}
declare module '*svelte-adapter-bunserve' {
	export type Platform = never;
	export type WebSocket<User> = never;
}

declare module '*svelte-adapter-uws/platform-contract' {
	export type PlatformContract = never;
}
declare module '*svelte-adapter-ws/platform-contract' {
	export type PlatformContract = never;
}
declare module '*svelte-adapter-bunserve/platform-contract' {
	export type PlatformContract = never;
}

declare module '*svelte-adapter-uws/plugins/webhooks' {
	export type WebhookAdmission = never;
	export type RetryBudget = never;
	export type WebhookBreaker = never;
}
declare module '*svelte-adapter-ws/plugins/webhooks' {
	export type WebhookAdmission = never;
	export type RetryBudget = never;
	export type WebhookBreaker = never;
}
declare module '*svelte-adapter-bunserve/plugins/webhooks' {
	export type WebhookAdmission = never;
	export type RetryBudget = never;
	export type WebhookBreaker = never;
}

declare module '*svelte-adapter-uws/client' {
	export type ConnectionRevocation = never;
	export type WSEvent = never;
}
declare module '*svelte-adapter-ws/client' {
	export type ConnectionRevocation = never;
	export type WSEvent = never;
}
declare module '*svelte-adapter-bunserve/client' {
	export type ConnectionRevocation = never;
	export type WSEvent = never;
}
