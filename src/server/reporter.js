// @ts-check

/**
 * Call an error reporter of the application, such as `onError`, if there is
 * one. A reporter that throws or rejects is ignored. Callers must not wait for
 * the returned promise: a reporter may never settle.
 * @param {any} owner The object that holds the reporter, also its `this`.
 * @param {string} name
 * @param {...any} args
 * @returns {Promise<void> | undefined} Settles with an async reporter, never rejects.
 */
export function _report(owner, name, ...args) {
	try {
		const pending = owner?.[name]?.(...args);
		if (typeof pending?.then === 'function') return Promise.resolve(pending).then(() => {}, () => {});
	} catch { /* The original failure goes on. */ }
}
