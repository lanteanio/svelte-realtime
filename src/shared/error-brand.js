// @ts-check

// Registry symbols mark RpcError and LiveError on their prototypes, so a
// check recognizes an instance created by another evaluation of the same
// class. Vite development can evaluate this package twice in one process:
// the server entry runs in Node while modules that reach it through a
// relative import run in the SSR module graph.

export const RPC_ERROR_BRAND = /* @__PURE__ */ Symbol.for('svelte-realtime.rpc-error');
export const LIVE_ERROR_BRAND = /* @__PURE__ */ Symbol.for('svelte-realtime.live-error');

/**
 * Whether `value` inherits `brand` from an own prototype descriptor, from any
 * copy of its class. The walk avoids reading value[brand] directly. It can
 * invoke prototype or descriptor traps and the inherited brand getter.
 * @param {unknown} value
 * @param {symbol} brand
 * @returns {boolean}
 */
export function hasErrorBrand(value, brand) {
	if (value === null || typeof value !== 'object') return false;
	try {
		let proto = Object.getPrototypeOf(value);
		for (let depth = 0; proto !== null && depth < 64; depth++) {
			const desc = Object.getOwnPropertyDescriptor(proto, brand);
			if (desc) {
				if (typeof desc.get === 'function') return desc.get.call(value) === true;
				return desc.value === true;
			}
			proto = Object.getPrototypeOf(proto);
		}
	} catch {
		return false;
	}
	return false;
}
