// @ts-check
//
// Recognizes the topics of a stream whose topic function checks, converts or
// branches on its arguments. No placeholder survives such a function, so the
// name of a published topic is the only evidence: call the function with the
// segments of that name and see whether it returns the same name again.

/** Calls spent on one topic name for one function. */
export const INFERENCE_CALLS = 64;
/** Topic names a function remembers its answer for. */
export const INFERENCE_NAMES = 4096;
/** Learned argument positions, newest first. */
const LAYOUTS_MAX = 16;
const NAME_MAX = 512;
const SEGMENTS_MAX = 16;
const VALUES_MAX = 32;
const ARITY_MAX = 8;

// An argument is one segment between `/` and `:`, or a part of one cut at
// other punctuation or after leading letters, as in `room-7` and `user42`.
// A name never starts with an unconstrained argument: a function that accepts
// any leading segment could claim the topics of the whole application.
const INNER = /[\s._\-|#@~+,;=&!$*()]/;
const LETTERS = /^\p{L}+(?=\d)/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where an argument sits: the segment, the inner parts skipped from the left
 * and from the right, and the last part it takes in the name it was found in.
 * @typedef {{ segment: number, left: number, right: number, last: number }} Slot
 */

/** Where a segment can be cut, as [end of the left part, start of the right part]. @param {string} segment */
function cuts(segment) {
	/** @type {[number, number][]} */
	const at = [];
	const letters = LETTERS.exec(segment)?.[0].length;
	if (letters !== undefined) at.push([letters, letters]);
	for (let i = 0; i < segment.length; i++) if (INNER.test(segment[i])) at.push([i, i + 1]);
	return at;
}

/** @param {string[]} segments @param {[number, number][][]} segmentCuts @param {Slot} slot */
function read(segments, segmentCuts, { segment, left, right }) {
	const text = segments[segment];
	if (!text) return undefined;
	if (left === 0 && right === 0) return text;
	const at = segmentCuts[segment];
	if (left + right > at.length) return undefined;
	const value = text.slice(left === 0 ? 0 : at[left - 1][1], right === 0 ? undefined : at[at.length - right][0]);
	return value === '' ? undefined : value;
}

/** The argument a client may have sent for this text. @param {string} text @param {boolean} convert */
function argument(text, convert) {
	if (!convert) return text;
	if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
	if (text === 'true' || text === 'false') return text === 'true';
	if (text.includes('%')) { try { return decodeURIComponent(text); } catch {} }
	return text;
}

/**
 * Shift ASCII letters and digits while preserving length, case and punctuation
 * so same-shape open validators (such as `/^[a-z]{1,8}$/`) accept the probe.
 * @param {string} text
 * @param {number} letterShift
 * @param {number} digitShift
 */
function shiftText(text, letterShift, digitShift) {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 97 && code <= 122) out += String.fromCharCode(97 + ((code - 97 + letterShift) % 26));
		else if (code >= 65 && code <= 90) out += String.fromCharCode(65 + ((code - 65 + letterShift) % 26));
		else if (code >= 48 && code <= 57) out += String.fromCharCode(48 + ((code - 48 + digitShift) % 10));
		else out += text[i];
	}
	return out;
}

const HEX_RE = /^[0-9a-f]+$/i;

/**
 * Shift hex characters within their own class (`a-f`, `A-F`, `0-9`) so both
 * pure-hex validators and leading-letter slug validators stay satisfied.
 * @param {string} text @param {number} letterShift @param {number} digitShift
 */
function shiftHex(text, letterShift, digitShift) {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 97 && code <= 102) out += String.fromCharCode(97 + ((code - 97 + letterShift) % 6));
		else if (code >= 65 && code <= 70) out += String.fromCharCode(65 + ((code - 65 + letterShift) % 6));
		else if (code >= 48 && code <= 57) out += String.fromCharCode(48 + ((code - 48 + digitShift) % 10));
		else out += text[i];
	}
	return out;
}

/**
 * Two synthetic probes of the same syntactic class and length as a leading
 * segment. A function that echoes both accepts an open domain rather than a
 * closed prefix allowlist and must not claim unrelated topics.
 * @param {string} text
 * @param {any} value
 * @returns {any[]}
 */
function leadingProbes(text, value) {
	if (typeof value === 'boolean') return ['z9k7q3m1x5', 'q4m8n2p6v0'];
	if (typeof value === 'number') {
		if (!Number.isInteger(value)) return [value + 1, value + 2];
		return value > 1 ? [value - 1, value + 1] : [value + 1, value + 2];
	}
	if (UUID_RE.test(text)) {
		const lower = text.toLowerCase();
		const candidates = [
			'00000000-0000-4000-8000-000000000001',
			'00000000-0000-4000-8000-000000000002',
			'00000000-0000-4000-8000-000000000003'
		];
		return candidates.filter(c => c !== lower).slice(0, 2);
	}
	if (HEX_RE.test(text)) return [shiftHex(text, 2, 3), shiftHex(text, 4, 7)];
	const a = shiftText(text, 13, 3);
	const b = shiftText(text, 7, 7);
	return [a === text ? 'z9k7q3m1x5' : a, b === text || b === a ? 'q4m8n2p6v0' : b];
}

/** Whole segments first, then parts of segments, then closed leading prefixes. @param {string[]} segments @param {[number, number][][]} segmentCuts */
function slotsOf(segments, segmentCuts) {
	/** @type {Slot[]} */
	const whole = [];
	/** @type {Slot[]} */
	const inner = [];
	for (let segment = 0; segment < segments.length; segment++) {
		if (segments[segment] === '') continue;
		const count = segmentCuts[segment].length;
		if (segment > 0) whole.push({ segment, left: 0, right: 0, last: count });
		for (let right = 0; right <= count; right++) {
			for (let left = right === 0 || segment === 0 ? 1 : 0; left + right <= count && inner.length < VALUES_MAX; left++) {
				inner.push({ segment, left, right, last: count - right });
			}
		}
	}
	if (segments.length > 1 && segments[0] !== '' && inner.length < VALUES_MAX) {
		inner.push({ segment: 0, left: 0, right: 0, last: segmentCuts[0].length });
	}
	return { whole, inner };
}

/** @param {Slot} a @param {Slot} b */
function before(a, b) {
	return a.segment < b.segment || (a.segment === b.segment && a.last < b.left);
}

/**
 * Every way to fill `count` arguments from `slots`: arguments in the order of
 * the name first, then every other order, one slot serving several included.
 * @param {Slot[]} slots
 * @param {number} count
 * @returns {Generator<Slot[]>}
 */
function* assignments(slots, count) {
	const ordered = slots.slice().sort((a, b) => a.segment - b.segment || a.left - b.left || a.right - b.right);
	/** @type {Slot[]} */
	const chosen = [];
	/** @param {boolean} rising @returns {Generator<Slot[]>} */
	function* fill(rising) {
		if (chosen.length === count) {
			if (rising || !chosen.every((slot, i) => i === 0 || before(chosen[i - 1], slot))) yield chosen.slice();
			return;
		}
		// A single argument follows the given preference instead.
		for (const slot of rising && count > 1 ? ordered : slots) {
			if (rising && chosen.length > 0 && !before(chosen[chosen.length - 1], slot)) continue;
			chosen.push(slot);
			yield* fill(rising);
			chosen.pop();
		}
	}
	yield* fill(true);
	if (count > 1) yield* fill(false);
}

/**
 * @param {(args: any[]) => unknown} call - the topic function without its ctx;
 *   anything but a string means the arguments do not fit
 * @param {number} arity - declared arguments after ctx
 * @returns {(topic: string) => number} how many characters of the name its
 *   arguments make up, or -1 when the function does not produce the name
 */
export function createTopicInference(call, arity) {
	/** @type {{ slots: Slot[], convert: number }[]} */
	let layouts = [];
	/** @type {Map<string, number>} */
	const answers = new Map();

	/** @param {string} topic @param {Slot[]} slots @param {string[]} texts @param {any[]} args @param {number} size @param {number} leadingIdx */
	function verifyHit(topic, slots, texts, args, size, leadingIdx) {
		if (call(args) !== topic) return -1;
		if (leadingIdx !== -1) {
			const probes = leadingProbes(texts[leadingIdx], args[leadingIdx]);
			if (probes.length > 0) {
				let echoed = 0;
				for (const sentinel of probes) {
					const probed = args.slice();
					for (let i = 0; i < slots.length; i++) {
						if (slots[i].segment === 0 && slots[i].left === 0) probed[i] = sentinel;
					}
					const check = call(probed);
					if (typeof check === 'string' && check.toLowerCase().startsWith(String(sentinel).toLowerCase())) echoed++;
					else break;
				}
				if (echoed === probes.length) return -1;
			}
		}
		return size;
	}

	/** @param {string[]} segments @param {[number, number][][]} segmentCuts @param {string} topic @param {Slot[]} slots @param {number} convert */
	function attemptLayout(segments, segmentCuts, topic, slots, convert) {
		const texts = [];
		const args = [];
		let size = 0;
		let converted = 0;
		let leadingIdx = -1;
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i];
			const text = read(segments, segmentCuts, slot);
			if (text === undefined) return -1;
			if (slot.segment === 0 && slot.left === 0 && leadingIdx === -1) leadingIdx = i;
			texts.push(text);
			size += text.length;
			const value = argument(text, (convert & (1 << i)) !== 0);
			if (value !== text) converted |= 1 << i;
			args.push(value);
		}
		if (converted !== convert) return -1;
		return verifyHit(topic, slots, texts, args, size, leadingIdx);
	}

	/** @param {string} topic */
	function infer(topic) {
		if (topic.length > NAME_MAX) return -1;
		const segments = topic.split(/[/:]/);
		if (segments.length > SEGMENTS_MAX) return -1;
		const segmentCuts = segments.map(cuts);
		for (const { slots, convert } of layouts) {
			const size = attemptLayout(segments, segmentCuts, topic, slots, convert);
			if (size >= 0) return size;
		}
		const { whole, inner } = slotsOf(segments, segmentCuts);
		// Default, optional and rest parameters do not always match a
		// function's declared length. Cap total calls across all arities.
		/** @type {number[]} */
		const counts = arity === 0 ? [0, 1, 2] : [0];
		if (arity > 0) {
			if (arity <= ARITY_MAX) counts.push(arity);
			for (let c = Math.min(arity - 1, ARITY_MAX); c >= 1; c--) counts.push(c);
			if (arity + 1 <= ARITY_MAX) counts.push(arity + 1);
		}
		let extraLeft = INFERENCE_CALLS;
		for (const count of counts) {
			let left = count === arity ? INFERENCE_CALLS : Math.min(INFERENCE_CALLS / 4, extraLeft);
			if (left <= 0) continue;
			for (const slots of [whole, whole.concat(inner)]) {
				for (const chosen of assignments(slots, count)) {
					if (slots !== whole && !chosen.some(slot => slot.left + slot.right > 0 || slot.segment === 0)) continue;
					// Pre-read slot texts and find which slots have a distinct
					// converted reading so non-convertible slots iterate zero
					// extra masks.
					const texts = new Array(count);
					const converted = new Array(count);
					let size = 0;
					let convertible = 0;
					let leadingIdx = -1;
					let valid = true;
					for (let i = 0; i < count; i++) {
						const slot = chosen[i];
						const text = read(segments, segmentCuts, slot);
						if (text === undefined) { valid = false; break; }
						if (slot.segment === 0 && slot.left === 0 && leadingIdx === -1) leadingIdx = i;
						texts[i] = text;
						size += text.length;
						const conv = argument(text, true);
						converted[i] = conv;
						if (conv !== text) convertible |= 1 << i;
					}
					if (!valid) continue;
					// Text first, then all convertible slots converted, then
					// proper non-empty submasks of convertible slots.
					/** @type {number[]} */
					const masks = [0];
					if (convertible !== 0) {
						masks.push(convertible);
						for (let sub = (convertible - 1) & convertible; sub > 0; sub = (sub - 1) & convertible) {
							masks.push(sub);
						}
					}
					for (let m = 0; m < masks.length && left > 0; m++) {
						const convert = masks[m];
						const args = new Array(count);
						for (let i = 0; i < count; i++) args[i] = (convert & (1 << i)) !== 0 ? converted[i] : texts[i];
						left--;
						if (count !== arity) extraLeft--;
						const hit = verifyHit(topic, chosen, texts, args, size, leadingIdx);
						if (hit < 0) continue;
						layouts = [{ slots: chosen, convert }, ...layouts].slice(0, LAYOUTS_MAX);
						return hit;
					}
					if (left <= 0) break;
				}
				if (left <= 0 || inner.length === 0) break;
			}
		}
		return -1;
	}

	return topic => {
		const known = answers.get(topic);
		if (known !== undefined) return known;
		const size = infer(topic);
		if (answers.size === INFERENCE_NAMES) answers.delete(answers.keys().next().value);
		answers.set(topic, size);
		return size;
	};
}
