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

/** @param {string[]} segments @param {Slot} slot */
function read(segments, { segment, left, right }) {
	const text = segments[segment];
	if (!text) return undefined;
	if (left === 0 && right === 0) return text;
	const at = cuts(text);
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
 * A synthetic value of the same syntactic class as a leading segment, used to
 * verify a function only matches a closed prefix rather than echoing any name.
 * @param {string} text
 * @param {any} value
 */
function leadingProbe(text, value) {
	if (typeof value === 'number') return value === 987654321 ? 987654322 : 987654321;
	if (typeof value === 'boolean') return !value;
	if (UUID_RE.test(text)) {
		return text.toLowerCase() === '00000000-0000-4000-8000-000000000001'
			? '00000000-0000-4000-8000-000000000002'
			: '00000000-0000-4000-8000-000000000001';
	}
	return text === 'z9k7q3m1x5' ? 'q4m8n2p6v0' : 'z9k7q3m1x5';
}

/** Whole segments first, then parts of segments, then closed leading prefixes. @param {string[]} segments */
function slotsOf(segments) {
	/** @type {Slot[]} */
	const whole = [];
	/** @type {Slot[]} */
	const inner = [];
	for (let segment = 0; segment < segments.length; segment++) {
		if (segments[segment] === '') continue;
		const count = cuts(segments[segment]).length;
		if (segment > 0) whole.push({ segment, left: 0, right: 0, last: count });
		for (let right = 0; right <= count; right++) {
			for (let left = right === 0 || segment === 0 ? 1 : 0; left + right <= count && inner.length < VALUES_MAX; left++) {
				inner.push({ segment, left, right, last: count - right });
			}
		}
	}
	if (segments.length > 1 && segments[0] !== '' && inner.length < VALUES_MAX) {
		inner.push({ segment: 0, left: 0, right: 0, last: cuts(segments[0]).length });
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

	/** @param {string[]} segments @param {string} topic @param {Slot[]} slots @param {number} convert */
	function attempt(segments, topic, slots, convert) {
		const args = [];
		let size = 0;
		let converted = 0;
		let leadingIdx = -1;
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i];
			const text = read(segments, slot);
			if (text === undefined) return -1;
			if (slot.segment === 0 && slot.left === 0 && leadingIdx === -1) leadingIdx = i;
			size += text.length;
			const value = argument(text, (convert & (1 << i)) !== 0);
			if (value !== text) converted |= 1 << i;
			args.push(value);
		}
		// Converting text that has no other reading repeats an earlier call.
		if (converted !== convert) return -2;
		if (call(args) !== topic) return -1;
		if (leadingIdx !== -1) {
			// A function that echoes an arbitrary leading segment has no fixed
			// namespace and must not claim unrelated topics.
			const probed = args.slice();
			const sentinel = leadingProbe(segments[0], args[leadingIdx]);
			for (let i = 0; i < slots.length; i++) {
				if (slots[i].segment === 0 && slots[i].left === 0) probed[i] = sentinel;
			}
			const check = call(probed);
			if (typeof check === 'string' && check.toLowerCase().startsWith(String(sentinel).toLowerCase())) return -1;
		}
		return size;
	}

	/** @param {string} topic */
	function infer(topic) {
		if (topic.length > NAME_MAX) return -1;
		const segments = topic.split(/[/:]/);
		if (segments.length > SEGMENTS_MAX) return -1;
		for (const { slots, convert } of layouts) {
			const size = attempt(segments, topic, slots, convert);
			if (size >= 0) return size;
		}
		const { whole, inner } = slotsOf(segments);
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
					// Text first, then every argument as the number, boolean or
					// decoded text it may have been, then the mixtures.
					const all = (1 << count) - 1;
					for (let i = 0; i <= all && left > 0; i++) {
						const convert = i === 0 ? 0 : i === 1 ? all : i - 1;
						const size = attempt(segments, topic, chosen, convert);
						if (size === -2) continue;
						left--;
						if (count !== arity) extraLeft--;
						if (size < 0) continue;
						layouts = [{ slots: chosen, convert }, ...layouts].slice(0, LAYOUTS_MAX);
						return size;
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
