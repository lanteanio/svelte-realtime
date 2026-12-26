// @ts-check
// Merge kind `presence`: the members of a roster, whose fields change one by one.
import { _admitOrdered, _isOrdered } from './stream-order.js';

const _PRESENCE_FIELD_ORDER_MAX = 128;

/** @param {any} core What a stream shows its parts, see `rows` in stream.js. */
export function __mergePresence(core) {
	const { shape } = core;
	/**
	 * Per-key, per-field publisher marks for presence field updates, so a field
	 * update its publisher already superseded for the SAME field is ignored
	 * while updates to other fields still apply. Cleared on leave, set, and
	 * every snapshot.
	 * @type {Map<any, Map<string, Map<string, number>>>}
	 */
	const fieldOrder = new Map();

	/**
	 * Presence keys whose entry a field update created before any join for
	 * the key arrived. The join lands on such an entry instead of replacing
	 * it. Cleared on leave, set, refreshed, and every snapshot.
	 * @type {Set<any>}
	 */
	const seeded = new Set();

	return {
		keyed: true,
		/** @param {any} value @param {any} index @param {string} event @param {any} data @param {boolean} local @param {{ data?: any } | null} presenceDelta */
		merge(value, index, event, data, local, presenceDelta) {
			if (event !== 'set' && (data == null || typeof data !== 'object' || data.key === undefined)) {
				core.warnMissingKey();
				return { value, replaced: false, modified: false };
			}
			if (!Array.isArray(value)) { value = []; index.clear(); }
			if (event === 'join') {
				// A join keeps the key's publisher marks: a publisher's sequence
				// runs on across it, so an update that publisher superseded is
				// still stale once the joined entry has replaced the old one.
				const idx = index.get(data.key);
				if (idx !== undefined) {
					if (seeded.has(data.key)) {
						// Field updates overtook this join on the way here (the
						// server publishes a member's updates only after its join,
						// but a relay between instances may reorder them) and
						// seeded the entry. Their fields are newer than the join,
						// so they stay on the joined entry.
						value[idx] = { ...data, ...value[idx] };
						if (!local) seeded.delete(data.key);
					} else {
						value[idx] = data;
					}
				} else {
					index.set(data.key, value.length);
					value.push(data);
				}
			} else if (event === 'leave') {
				if (!local) {
					fieldOrder.delete(data.key);
					seeded.delete(data.key);
				}
				const idx = index.get(data.key);
				if (idx !== undefined) {
					index.delete(data.key);
					const last = value.length - 1;
					if (idx < last) {
						const swapped = value[last];
						value[idx] = swapped;
						index.set(swapped.key, idx);
					}
					value.length = last;
				}
			} else if (event === 'update') {
				// Field-level delta: shallow-merge the changed fields into the
				// roster entry, preserving the key and the rest of the payload.
				// A delta that overtook its join (no entry yet) seeds an entry
				// without `data`, which the join lands on (see above) and which
				// the multiplayer room views leave out until then.
				const member = data.key;
				const ordered = !local && _isOrdered(data);
				let order = ordered ? fieldOrder.get(member) : undefined;
				// Hold a single change without a temporary patch object. A getter
				// can deliver another update, so read all fields before copying the row.
				let pendingField, pendingValue;
				let fields = null;
				for (const field of Object.keys(data)) {
					if (field === 'key' || field === '__proto__' || field === 'constructor' || field === 'prototype') continue;
					if (ordered) {
						// A publisher can supersede one field without replacing the others.
						if (field === '_p' || field === '_n') continue;
						if (!order) { order = new Map(); fieldOrder.set(member, order); }
						let marks = order.get(field);
						if (!marks) {
							if (order.size >= _PRESENCE_FIELD_ORDER_MAX) {
								const oldest = order.keys().next().value;
								if (oldest !== undefined) order.delete(oldest);
							}
							marks = new Map();
							order.set(field, marks);
						} else if (order.size > 1) {
							order.delete(field);
							order.set(field, marks);
						}
						if (!_admitOrdered(marks, data)) continue;
					}
					if (pendingField !== undefined) (fields ??= { key: member })[pendingField] = pendingValue;
					pendingField = field;
					pendingValue = data[field];
				}
				if (pendingField === undefined && ordered) return { value, replaced: false, modified: false };
				const idx = index.get(member);
				const direct = fields === null && idx !== undefined && !presenceDelta;
				fields ??= direct ? { ...value[idx], key: member } : { key: member };
				if (pendingField !== undefined) fields[pendingField] = pendingValue;
				if (presenceDelta) presenceDelta.data = idx === undefined ? { ...fields } : fields;
				if (idx !== undefined) {
					value[idx] = direct ? fields : { ...value[idx], ...fields };
				} else {
					index.set(member, value.length);
					value.push(fields);
					if (!local) seeded.add(member);
				}
			} else if (event === 'set') {
				if (!local) {
					fieldOrder.clear();
					seeded.clear();
				}
				value = core.ownRows(data, index);
				return { value, replaced: true, modified: true };
			}
			const limited = shape.max && value.length > shape.max ? core.limitRows(value) : value;
			if (limited !== value) {
				core.rebuildIndexFn(limited, index);
				return { value: limited, replaced: true, modified: true };
			}
			return { value, replaced: false, modified: true };
		},
		refreshed() { seeded.clear(); },
		clearMarks() {
			fieldOrder.clear();
			seeded.clear();
		}
	};
}
