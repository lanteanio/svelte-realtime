// @ts-check

// Cron schedule parsing and matching. Pure helpers (no platform/state deps):
// `_parseCron` compiles an expression to per-field matchers, `_cronDateParts`
// reads the zoned wall-clock parts of an epoch-ms instant, and
// `_cronFieldMatch` tests a matcher against a value. The cron tick engine in
// server.js imports these back.

// English short weekday names mapped to the 0-6 (Sunday=0) convention the
// cron weekday field matches against, identical to the historical getDay()
// numbering. Pinning the formatter locale to 'en-US' keeps these names stable
// regardless of the host locale.
const _CRON_WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** @type {Intl.DateTimeFormat | null} */
let _cronFormatter = null;
/** @type {string | undefined} */
let _cronFormatterZone;

/**
 * Extract the cron date parts (second, minute, hour, day, month 1-12,
 * weekday 0-6 Sunday=0) for an epoch-ms reference, formatted in the given
 * IANA time zone. Passing `undefined` for the zone uses the host system zone,
 * which preserves the historical local-time cron behavior.
 * Explicit zones use Intl; the implicit system zone uses local Date getters.
 * Both consume the supplied epoch, so a seeded clock stays reproducible.
 *
 * @param {number} ms - epoch milliseconds
 * @param {string | undefined} tz - IANA zone, or undefined for the system zone
 * @returns {{ second: number, minute: number, hour: number, day: number, month: number, weekday: number }}
 */
export function _cronDateParts(ms, tz) {
	// Local getters observe process/system timezone changes without constructing
	// an Intl formatter solely to rediscover its default zone on every tick.
	if (tz === undefined) {
		const date = new Date(ms); // determinism-allow: converts the supplied epoch without reading the wall clock.
		if (!Number.isFinite(date.valueOf())) throw new RangeError('Invalid time value');
		return { second: date.getSeconds(), minute: date.getMinutes(), hour: date.getHours(), day: date.getDate(), month: date.getMonth() + 1, weekday: date.getDay() };
	}
	// Retain only one formatter when a simulation switches explicit zones.
	const zone = tz;
	if (_cronFormatter === null || zone !== _cronFormatterZone) {
		const fmt = new Intl.DateTimeFormat('en-US', {
			timeZone: zone,
			year: 'numeric', month: 'numeric', day: 'numeric',
			hour: 'numeric', minute: 'numeric', second: 'numeric',
			weekday: 'short',
			hour12: false
		});
		_cronFormatter = fmt;
		_cronFormatterZone = zone;
	}
	const fmt = _cronFormatter;
	const parts = fmt.formatToParts(ms);
	const get = (k) => Number(parts.find(p => p.type === k)?.value);
	let hour = get('hour');
	if (hour === 24) hour = 0; // some Intl impls render midnight as 24
	const wd = parts.find(p => p.type === 'weekday')?.value;
	return {
		second: get('second'),
		minute: get('minute'),
		hour,
		day: get('day'),
		month: get('month'),
		weekday: _CRON_WEEKDAY_INDEX[wd] ?? 0
	};
}

/**
 * Parse a 5- or 6-field cron expression into an array of field matchers.
 * 5-field form is `minute hour day month weekday` (fires at second `:00`
 * of each matching minute). 6-field form prepends `seconds` (Quartz /
 * node-cron convention) and unlocks sub-minute schedules; once any
 * 6-field schedule is registered the cron tick adapts to 1 Hz so the
 * seconds field is honored.
 *
 * Supports `*`, `N`, `N-M`, `N/S`, `N-M/S`, `*\/S`, and comma-separated lists
 * of any combination in every field. Weekday accepts `0` or `7` for Sunday.
 * @param {string} expr
 * @returns {(Set<number> | { step: number } | null)[]}
 */
export function _parseCron(expr) {
	if (typeof expr !== 'string') {
		throw new Error(`[svelte-realtime] Invalid cron expression '${expr}' - expected 5 fields (minute hour day month weekday) or 6 fields (seconds minute hour day month weekday)\n  See: https://svti.me/cron`);
	}
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5 && parts.length !== 6) {
		throw new Error(`[svelte-realtime] Invalid cron expression '${expr}' - expected 5 fields (minute hour day month weekday) or 6 fields (seconds minute hour day month weekday)\n  See: https://svti.me/cron`);
	}
	// Map each part to its semantic field index. 5-field input shifts
	// by one (no seconds) so fields land at indices 1..5; 6-field input
	// uses indices 0..5 directly.
	const offset = parts.length === 5 ? 1 : 0;
	return parts.map((field, idx) => _parseCronField(field, idx + offset));
}

/** Max values per cron field index: seconds, minute, hour, day, month, weekday */
const _CRON_RANGES = [[0, 59], [0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const _CRON_INT_RE = /^\d+$/;

/**
 * Parse a single cron field with validation.
 * Returns null for '*' (match all), `{ step: N }` for standalone `*\/N` on
 * 0-based fields, or a Set of allowed numeric values (with weekday 7
 * normalized to 0 for Sunday).
 * @param {string} field
 * @param {number} idx - Semantic field index (0=seconds, 1=minute, 2=hour, 3=day, 4=month, 5=weekday)
 * @returns {Set<number> | { step: number } | null}
 */
function _parseCronField(field, idx) {
	const [min, max] = _CRON_RANGES[idx] || [0, 59];
	const isWeekday = idx === 5;
	// Weekday steps over '*' or 'N/step' iterate 0..6 (Sunday..Saturday);
	// explicit values and ranges also accept 7 as an alias for Sunday (0).
	const stepMax = isWeekday ? 6 : max;
	const normalize = (v) => (isWeekday && v === 7 ? 0 : v);

	if (field === '*') return null;

	const items = field.split(',');
	/** @type {Set<number>} */
	const vals = new Set();
	let allWildcard = false;

	for (const item of items) {
		if (item === '') {
			throw new Error(`[svelte-realtime] Invalid cron value '${item}' in '${field}' - must be ${min}-${max}\n  See: https://svti.me/cron`);
		}
		const slashParts = item.split('/');
		if (slashParts.length > 2) {
			throw new Error(`[svelte-realtime] Invalid cron step '${item}' - step must be a positive integer\n  See: https://svti.me/cron`);
		}
		const base = slashParts[0];
		const hasStep = slashParts.length === 2;
		let step = 1;
		if (hasStep) {
			const stepStr = slashParts[1];
			if (!_CRON_INT_RE.test(stepStr)) {
				throw new Error(`[svelte-realtime] Invalid cron step '${item}' - step must be a positive integer\n  See: https://svti.me/cron`);
			}
			step = Number(stepStr);
			if (!Number.isSafeInteger(step) || step < 1) {
				throw new Error(`[svelte-realtime] Invalid cron step '${item}' - step must be a positive integer\n  See: https://svti.me/cron`);
			}
		}

		if (base === '*') {
			if (!hasStep) {
				allWildcard = true;
			} else if (items.length === 1 && min === 0) {
				// Standalone */step on 0-based fields (seconds, minute, hour,
				// weekday 0..6) matches value % step === 0 directly.
				return { step };
			} else {
				for (let i = min; i <= stepMax; i += step) vals.add(normalize(i));
			}
			continue;
		}

		if (base.includes('-')) {
			const rangeParts = base.split('-');
			if (rangeParts.length !== 2 || !_CRON_INT_RE.test(rangeParts[0]) || !_CRON_INT_RE.test(rangeParts[1])) {
				throw new Error(`[svelte-realtime] Invalid cron range '${item}' - values must be ${min}-${max}\n  See: https://svti.me/cron`);
			}
			const a = Number(rangeParts[0]);
			const b = Number(rangeParts[1]);
			if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < min || b > max || a > b) {
				throw new Error(`[svelte-realtime] Invalid cron range '${item}' - values must be ${min}-${max}\n  See: https://svti.me/cron`);
			}
			for (let i = a; i <= b; i += step) vals.add(normalize(i));
			continue;
		}

		if (!_CRON_INT_RE.test(base)) {
			throw new Error(`[svelte-realtime] Invalid cron value '${item}' in '${field}' - must be ${min}-${max}\n  See: https://svti.me/cron`);
		}
		const n = Number(base);
		if (!Number.isSafeInteger(n) || n < min || n > max) {
			throw new Error(`[svelte-realtime] Invalid cron value '${item}' in '${field}' - must be ${min}-${max}\n  See: https://svti.me/cron`);
		}
		if (hasStep) {
			const start = normalize(n);
			for (let i = start; i <= stepMax; i += step) vals.add(normalize(i));
		} else {
			vals.add(normalize(n));
		}
	}

	return allWildcard ? null : vals;
}

/**
 * Check if a value matches a cron field matcher.
 * @param {Set<number> | { step: number } | null} matcher
 * @param {number} value
 * @returns {boolean}
 */
export function _cronFieldMatch(matcher, value) {
	if (matcher === null) return true; // * matches all
	if (matcher instanceof Set) return matcher.has(value);
	return value % matcher.step === 0;
}
