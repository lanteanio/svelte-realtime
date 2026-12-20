// @ts-check
//
// A transient per-tick spatial grid for area-of-interest relevancy: bin the
// positioned entities of a smooth topic into grid cells once, then query per
// subscriber by center + radius (distance-SQUARED, no sqrt), walking only the
// cells the radius spans. Below INDEX_CROSSOVER, or when a radius spans more
// cells than there are entities (the deliver-all clamp), a flat scan is cheaper
// than building/probing the index.
//
// Slots identify catalog entries only for the current tick. The next build
// reuses the coordinate arrays, bucket chains and query buffer.

/** Up to this count, scan the coordinates directly. */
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
 * Select a bucket from the high bits so aligned cells spread across the
 * table. Fold in the upper word for coordinates outside the signed 32-bit
 * range. The bucket still compares both original coordinates for equality.
 * @param {number} x @param {number} y @param {number} shift
 * @internal
 */
export function cellSlot(x, y, shift) {
	let hx = Math.imul(x, 73856093);
	let hy = Math.imul(y, 19349663);
	if (x !== (x | 0) || y !== (y | 0)) {
		hx ^= Math.imul(x / 0x100000000, 83492791);
		hy ^= Math.imul(y / 0x100000000, 49979687);
	}
	// Different shifts prevent matching products on a diagonal cancelling out.
	return Math.imul(hx ^ (hx >>> 16) ^ hy ^ (hy >>> 15), 0x9e3779b1) >>> shift;
}

/**
 * Create a per-topic spatial index. Owns the per-tick scratch (a generation-stamped
 * open-addressing typed-array grid with intrusive linked lists and a reused query
 * output buffer).
 * @param {{ cell?: number, generationLimit?: number }} [opts] - grid cell size in position units (default 256).
 */
export function createSpatialIndex({ cell = 256, generationLimit = 0x7fffffff } = {}) {
	if (!Number.isFinite(cell) || cell <= 0) throw new RangeError('spatial cell must be a finite positive number');
	let tableCap = 128;
	let tableMask = tableCap - 1;
	let tableShift = 32 - Math.log2(tableCap);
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
	let built = false;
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
			tableShift = 32 - Math.log2(nextCap);
			bucketGen = new Int32Array(nextCap);
			bucketHead = new Int32Array(nextCap);
			bucketX = new Float64Array(nextCap);
			bucketY = new Float64Array(nextCap);
			gen = 1;
		} else {
			release();
		}
	}

	/**
	 * Insert entity index `i` into exact grid cell `(cx, cy)` using 32-bit
	 * `Math.imul` hashing and exact `(bucketX, bucketY)` open-addressing probe.
	 * @param {number} i @param {number} cx @param {number} cy
	 */
	function insertCell(i, cx, cy) {
		// No indexed query can reach these cells. A query outside the safe
		// grid domain still scans all of the original coordinates.
		if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) return;
		let slot = cellSlot(cx, cy, tableShift);
		while (bucketGen[slot] === gen) {
			if (bucketX[slot] === cx && bucketY[slot] === cy) {
				slotNext[i] = bucketHead[slot];
				bucketHead[slot] = i;
				return;
			}
			slot = (slot + 1) & tableMask;
		}
		bucketGen[slot] = gen;
		bucketX[slot] = cx;
		bucketY[slot] = cy;
		bucketHead[slot] = i;
		slotNext[i] = -1;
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
		built = n > 0;
		// Prepending in reverse preserves catalog order inside each cell.
		for (let i = n - 1; i >= 0; i--) {
			if (hasPos[i] === 0) continue;
			insertCell(i, Math.floor(xs[i] / cell), Math.floor(ys[i] / cell));
		}
	}

	/** Invalidate the current tick's bins in O(1) via generation bump. */
	function release() {
		built = false;
		gen++;
		if (gen >= generationLimit) {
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
		if (!built) {
			out.length = 0;
			for (let a = 0; a < alwaysVisible.length; a++) out.push(alwaysVisible[a]);
			return out;
		}
		// Subtraction and squaring can round a point in the adjacent cell
		// onto the boundary. Widen only the cell search, never the distance test.
		const searchRadius = radius * (1 + 2 * Number.EPSILON);
		if (!cellRange(cx, cy, searchRadius, cell, n, range)) {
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
			for (let ix = 0; ix < width; ix++) {
				const qcx = x0 + ix;
				let slot = cellSlot(qcx, qcy, tableShift);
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

	/** Reset all scratch (topic teardown). */
	function reset() {
		out.length = 0;
		built = false;
		tableCap = 128;
		tableMask = tableCap - 1;
		tableShift = 32 - Math.log2(tableCap);
		bucketGen = new Int32Array(tableCap);
		bucketHead = new Int32Array(tableCap);
		bucketX = new Float64Array(tableCap);
		bucketY = new Float64Array(tableCap);
		slotNext = new Int32Array(64);
		gen = 0;
	}

	return { buildSoA, release, cullDirectSoA, cullIndexedSoA, reset };
}
