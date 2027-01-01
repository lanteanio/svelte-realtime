/** JSON values accepted as public error metadata. */
export type ErrorJsonValue = null | boolean | number | string | readonly ErrorJsonValue[] | { readonly [key: string]: ErrorJsonValue };

/** Explicit public error fields, bounded to 4096 serialized UTF-8 bytes together. */
export interface ErrorMetadata {
	readonly params?: { readonly [key: string]: ErrorJsonValue };
	readonly details?: ErrorJsonValue;
	/** Milliseconds the caller should wait before retrying the failed operation. */
	readonly retryAfter?: number;
}

/** Protocol compatibility metadata attached to strict PROTOCOL_MISMATCH errors. */
export interface ProtocolMismatchMetadata {
	readonly code: 'PROTOCOL_MISMATCH';
	readonly reason: 'missing' | 'invalid' | 'too-old' | 'too-new';
	readonly server: { readonly current: number; readonly minimum: number };
	readonly client: number | null;
	readonly action?: 'notify' | 'reject';
}

/** @internal */
export function copyErrorMetadata(value: unknown): ErrorMetadata;

/** @internal */
export function readOwn(object: unknown, key: string): any;

/** @internal */
export function copyErrorIssues(value: unknown): any[] | undefined;

/** @internal */
export function copyProtocolMismatch(value: unknown): ProtocolMismatchMetadata | undefined;
