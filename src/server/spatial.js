// @ts-check
//
// A transient per-tick spatial grid for area-of-interest relevancy: bin the
// positioned entities of a smooth topic into grid cells once, then query per
// subscriber by center + radius (distance-SQUARED, no sqrt), walking only the
// cells the radius spans. Below INDEX_CROSSOVER, or when a radius spans more
// cells than there are entities (the deliver-all clamp), a flat scan is cheaper
// than building/probing the index.
//
// Grounded in the proven cursor viewport culler (the shipped
// `svelte-adapter-uws-extensions/redis/cursor/spatial.js` /
// `svelte-adapter-uws/plugins/cursor/server.js`): identical packCell binning,
// bucket pool, and deliver-all clamp. The one generalization is the cull
// predicate - distance-squared against a radius (the open-arena area of
// interest) rather than the cursor's rect-bounds. The cross-repo unification of
// all three grids onto one shared primitive is a deferred follow-up; this stays
// realtime-local so area-of-interest relevancy ships without touching the
// working cursor hot path.
//
// Zero per-call allocation once warm: the cell index, its bucket pool, and the
// query-output buffer are reused across ticks.

/**
 * Entity count past which a query builds the spatial index instead of a flat
 * distance test over every entity. Below it the flat scan is cheaper than the
 * per-cell Map probes; above it the index earns a multiple-x win at the
 * thousands-of-entities mega-lobby tail.
 */
export const INDEX_CROSSOVER = 512;

/** Maximum spatial cells retained by one cells-mode subscriber, including hysteresis. */
export const MAX_CELL_BLOCK = 4096;

// Subnormal squares lose relative precision even when they are not zero.
const MIN_NORMAL_SQUARE = 2.2250738585072014e-308;

/**
 * Test a radius without overflowing or rounding subnormal squared distances
 * onto the same value. The ordinary squared-distance branch allocates nothing;
 * only extreme radii normalize their bounded coordinate deltas.
 * @param {number} dx @param {number} dy @param {number} radius @param {number} r2
 * @returns {boolean}
 * @internal
 */
export function withinRadius(dx, dy, radius, r2) {
	if (r2 >= MIN_NORMAL_SQUARE && Number.isFinite(r2)) return dx * dx + dy * dy <= r2;
	dx = Math.abs(dx); dy = Math.abs(dy);
	if (radius === Infinity) return true;
	if (radius === 0) return dx === 0 && dy === 0;
	if (!(dx <= radius && dy <= radius)) return false;
	dx /= radius; dy /= radius;
	return dx * dx + dy * dy <= 1;
}

/**
 * Resolve a finite rectangle whose cell coordinates and relative loop counters
 * are exact integers. `limit` bounds its work without multiplying dimensions
 * that may overflow. Infinity validates a reported center without scheduling a
 * cell walk; indexed queries and subscription blocks supply a finite limit.
 * The caller owns `out`, so successful queries allocate no range objects.
 * @param {number} x @param {number} y @param {number} radius
 * @param {number} cell @param {number} limit
 * @param {{ x: number, y: number, width: number, height: number }} out
 * @returns {boolean}
 */
export function cellRange(x, y, radius, cell, limit, out) {
	if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(radius) || radius < 0
		|| !Number.isFinite(cell) || cell <= 0 || !(limit >= 1)) return false;
	const x0 = Math.floor((x - radius) / cell), x1 = Math.floor((x + radius) / cell);
	const y0 = Math.floor((y - radius) / cell), y1 = Math.floor((y + radius) / cell);
	if (!Number.isSafeInteger(x0) || !Number.isSafeInteger(x1)
		|| !Number.isSafeInteger(y0) || !Number.isSafeInteger(y1)) return false;
	const width = x1 - x0 + 1, height = y1 - y0 + 1;
	if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1
		|| width > limit || height > limit || width > limit / height) return false;
	out.x = x0; out.y = y0; out.width = width; out.height = height;
	return true;
}

/**
 * Pack a grid cell coordinate pair into one numeric key. Covers +-32k cells per
 * axis (at the default 256-unit cell, +-8.3M position units). A key collision
 * can only over-deliver - every pulled entry is re-tested against the exact
 * radius - never blank a region.
 * @param {number} cx
 * @param {number} cy
 */
export function packCell(cx, cy) {
	return ((cx & 0xffff) << 16) | (cy & 0xffff);
}

/**
 * Create a per-topic spatial index. Owns the per-tick scratch (a generation-stamped
 * open-addressing typed-array grid with intrusive linked lists and a reused query
 * output buffer).
 * @param {{ cell?: number }} [opts] - grid cell size in position units (default 256).
 */
export function createSpatialIndex({ cell = 256 } = {}) {
	if (!Number.isFinite(cell) || cell <= 0) throw new RangeError('spatial cell must be a finite positive number');
	let tableCap = 128;
	let tableMask = tableCap - 1;
	/** @type {Int32Array} generation stamp per open-addressing bucket */
	let bucketGen = new Int32Array(tableCap);
	/** @type {Int32Array} head entity index (-1 if empty) per bucket */
	let bucketHead = new Int32Array(tableCap);
	/** @type {Float64Array} exact integer cell X coordinate per active bucket */
	let bucketX = new Float64Array(tableCap);
	/** @type {Float64Array} exact integer cell Y coordinate per active bucket */
	let bucketY = new Float64Array(tableCap);
	/** @type {Int32Array} intrusive next-entity-index chain (sized >= n) */
	let slotNext = new Int32Array(64);
	let gen = 0;
	let builtCount = 0;
	/** @type {number[]} reused query result (entry indices) */
	const out = [];
	const range = { x: 0, y: 0, width: 0, height: 0 };

	/**
	 * Advance generation and ensure table capacity keeps load factor <= 0.5
	 * BEFORE inserting tick entities.
	 * @param {number} n
	 */
	function prepareTable(n) {
		if (slotNext.length < n) {
			let nextSlot = slotNext.length;
			while (nextSlot < n) nextSlot *= 2;
			slotNext = new Int32Array(nextSlot);
		}
		const minCap = Math.max(64, n * 2);
		if (tableCap < minCap) {
			let nextCap = tableCap;
			while (nextCap < minCap) nextCap *= 2;
			tableCap = nextCap;
			tableMask = nextCap - 1;
			bucketGen = new Int32Array(nextCap);
			bucketHead = new Int32Array(nextCap);
			bucketX = new Float64Array(nextCap);
			bucketY = new Float64Array(nextCap);
			gen = 1;
		} else {
			gen++;
			if (gen >= 0x7fffffff) {
				bucketGen.fill(0);
				gen = 1;
			}
		}
		builtCount = 0;
	}

	/**
	 * Insert entity index `i` into exact grid cell `(cx, cy)` using 32-bit
	 * `Math.imul` hashing and exact `(bucketX, bucketY)` open-addressing probe.
	 * @param {number} i @param {number} cx @param {number} cy
	 */
	function insertCell(i, cx, cy) {
		let slot = ((Math.imul(cx | 0, 73856093) ^ Math.imul(cy | 0, 19349663)) >>> 0) & tableMask;
		while (bucketGen[slot] === gen) {
			if (bucketX[slot] === cx && bucketY[slot] === cy) {
				slotNext[i] = bucketHead[slot];
				bucketHead[slot] = i;
				builtCount++;
				return;
			}
			slot = (slot + 1) & tableMask;
		}
		bucketGen[slot] = gen;
		bucketX[slot] = cx;
		bucketY[slot] = cy;
		bucketHead[slot] = i;
		slotNext[i] = -1;
		builtCount++;
	}

	/**
	 * Bin this tick's positioned entities into cells from SoA typed arrays.
	 * @param {Float64Array} xs
	 * @param {Float64Array} ys
	 * @param {Uint8Array} hasPos
	 * @param {number} n
	 */
	function buildSoA(xs, ys, hasPos, n) {
		prepareTable(n);
		for (let i = 0; i < n; i++) {
			if (hasPos[i] === 0) continue;
			insertCell(i, Math.floor(xs[i] / cell), Math.floor(ys[i] / cell));
		}
	}

	/**
	 * Bin this tick's positioned entities into cells. A null position is
	 * always-visible (delivered to every subscriber) and is never binned - the
	 * caller passes those indices to every query via `alwaysVisible`.
	 * @param {Array<{ x: number, y: number } | null>} positions - resolved position per entry index
	 * @param {number} n - positions.length
	 */
	function build(positions, n) {
		prepareTable(n);
		for (let i = 0; i < n; i++) {
			const p = positions[i];
			if (p === null) continue;
			insertCell(i, Math.floor(p.x / cell), Math.floor(p.y / cell));
		}
	}

	/** Invalidate the current tick's bins in O(1) via generation bump. */
	function release() {
		builtCount = 0;
		gen++;
		if (gen >= 0x7fffffff) {
			bucketGen.fill(0);
			gen = 1;
		}
	}

	/**
	 * Flat distance-squared cull over SoA typed arrays.
	 * @param {number} cx @param {number} cy @param {number} radius
	 * @param {Float64Array} xs @param {Float64Array} ys @param {Uint8Array} hasPos
	 * @param {number} n
	 * @param {number[]} alwaysVisible
	 * @returns {number[]}
	 */
	function cullDirectSoA(cx, cy, radius, xs, ys, hasPos, n, alwaysVisible) {
		const r2 = radius * radius;
		out.length = 0;
		for (let a = 0; a < alwaysVisible.length; a++) out.push(alwaysVisible[a]);
		if (r2 < MIN_NORMAL_SQUARE || !Number.isFinite(r2)) {
			for (let i = 0; i < n; i++) {
				if (hasPos[i] === 0) continue;
				if (withinRadius(xs[i] - cx, ys[i] - cy, radius, r2)) out.push(i);
			}
			return out;
		}
		for (let i = 0; i < n; i++) {
			if (hasPos[i] === 0) continue;
			const dx = xs[i] - cx;
			const dy = ys[i] - cy;
			if (dx * dx + dy * dy <= r2) out.push(i);
		}
		return out;
	}

	/**
	 * Spatial-index cull over SoA typed arrays.
	 * @param {number} cx @param {number} cy @param {number} radius
	 * @param {Float64Array} xs @param {Float64Array} ys @param {Uint8Array} hasPos
	 * @param {number} n
	 * @param {number[]} alwaysVisible
	 * @returns {number[]}
	 */
	function cullIndexedSoA(cx, cy, radius, xs, ys, hasPos, n, alwaysVisible) {
		if (builtCount === 0) {
			out.length = 0;
			for (let a = 0; a < alwaysVisible.length; a++) out.push(alwaysVisible[a]);
			return out;
		}
		if (!cellRange(cx, cy, radius, cell, n, range)) {
			return cullDirectSoA(cx, cy, radius, xs, ys, hasPos, n, alwaysVisible);
		}
		const r2 = radius * radius;
		if (r2 < MIN_NORMAL_SQUARE || !Number.isFinite(r2)) {
			return cullDirectSoA(cx, cy, radius, xs, ys, hasPos, n, alwaysVisible);
		}
		out.length = 0;
		for (let a = 0; a < alwaysVisible.length; a++) out.push(alwaysVisible[a]);
		const { x: x0, y: y0, width, height } = range;
		for (let iy = 0; iy < height; iy++) {
			const qcy = y0 + iy;
			const hy = Math.imul(qcy | 0, 19349663);
			for (let ix = 0; ix < width; ix++) {
				const qcx = x0 + ix;
				let slot = ((Math.imul(qcx | 0, 73856093) ^ hy) >>> 0) & tableMask;
				while (bucketGen[slot] === gen) {
					if (bucketX[slot] === qcx && bucketY[slot] === qcy) {
						for (let i = bucketHead[slot]; i !== -1; i = slotNext[i]) {
							const dx = xs[i] - cx;
							const dy = ys[i] - cy;
							if (dx * dx + dy * dy <= r2) out.push(i);
						}
						break;
					}
					slot = (slot + 1) & tableMask;
				}
			}
		}
		return out;
	}

	/**
	 * Flat distance-squared cull over every entity. Used below INDEX_CROSSOVER,
	 * where the set is small enough that building an index does not pay. Writes
	 * the in-radius entry indices (plus every always-visible index) into the
	 * shared `out` buffer.
	 * @param {number} cx @param {number} cy @param {number} radius
	 * @param {Array<{ x: number, y: number } | null>} positions
	 * @param {number} n
	 * @param {number[]} alwaysVisible - entry indices with no resolvable position
	 * @returns {number[]}
	 */
	function cullDirect(cx, cy, radius, positions, n, alwaysVisible) {
		const r2 = radius * radius;
		out.length = 0;
		for (let a = 0; a < alwaysVisible.length; a++) out.push(alwaysVisible[a]);
		// Keep the ordinary squared-distance loop unchanged. At the numeric
		// extremes, normalize bounded deltas before squaring them. An infinite
		// broadphase radius deliberately over-delivers instead of losing targets.
		if (r2 < MIN_NORMAL_SQUARE || !Number.isFinite(r2)) {
			for (let i = 0; i < n; i++) {
				const p = positions[i];
				if (p === null) continue;
				if (withinRadius(p.x - cx, p.y - cy, radius, r2)) out.push(i);
			}
			return out;
		}
		for (let i = 0; i < n; i++) {
			const p = positions[i];
			if (p === null) continue;
			const dx = p.x - cx;
			const dy = p.y - cy;
			if (dx * dx + dy * dy <= r2) out.push(i);
		}
		return out;
	}

	/**
	 * Spatial-index cull: walk only the cells the radius's bounding box spans and
	 * distance-squared-test their entities. Per-subscriber cost is O(spanned
	 * cells + entities in them), not O(all entities). A radius spanning more cells
	 * than there are entities sees ~the whole board, so it falls back to the flat
	 * scan (the deliver-all clamp), bounding worst-case cost at O(entities).
	 * @param {number} cx @param {number} cy @param {number} radius
	 * @param {Array<{ x: number, y: number } | null>} positions
	 * @param {number} n
	 * @param {number[]} alwaysVisible
	 * @returns {number[]}
	 */
	function cullIndexed(cx, cy, radius, positions, n, alwaysVisible) {
		if (builtCount === 0) {
			out.length = 0;
			for (let a = 0; a < alwaysVisible.length; a++) out.push(alwaysVisible[a]);
			return out;
		}
		if (!cellRange(cx, cy, radius, cell, n, range)) {
			return cullDirect(cx, cy, radius, positions, n, alwaysVisible);
		}
		const r2 = radius * radius;
		if (r2 < MIN_NORMAL_SQUARE || !Number.isFinite(r2)) return cullDirect(cx, cy, radius, positions, n, alwaysVisible);
		out.length = 0;
		for (let a = 0; a < alwaysVisible.length; a++) out.push(alwaysVisible[a]);
		const { x: x0, y: y0, width, height } = range;
		for (let iy = 0; iy < height; iy++) {
			const qcy = y0 + iy;
			const hy = Math.imul(qcy | 0, 19349663);
			for (let ix = 0; ix < width; ix++) {
				const qcx = x0 + ix;
				let slot = ((Math.imul(qcx | 0, 73856093) ^ hy) >>> 0) & tableMask;
				while (bucketGen[slot] === gen) {
					if (bucketX[slot] === qcx && bucketY[slot] === qcy) {
						for (let i = bucketHead[slot]; i !== -1; i = slotNext[i]) {
							const p = positions[i];
							const dx = p.x - cx;
							const dy = p.y - cy;
							if (dx * dx + dy * dy <= r2) out.push(i);
						}
						break;
					}
					slot = (slot + 1) & tableMask;
				}
			}
		}
		return out;
	}

	/** Reset all scratch (topic teardown). */
	function reset() {
		out.length = 0;
		builtCount = 0;
		tableCap = 128;
		tableMask = tableCap - 1;
		bucketGen = new Int32Array(tableCap);
		bucketHead = new Int32Array(tableCap);
		bucketX = new Float64Array(tableCap);
		bucketY = new Float64Array(tableCap);
		slotNext = new Int32Array(64);
		gen = 0;
	}

	return { build, buildSoA, release, cullDirect, cullDirectSoA, cullIndexed, cullIndexedSoA, reset };
}
