// The grid receives one slot per catalog entry, including unpositioned rows.
export function coordinates(positions) {
	return [
		Float64Array.from(positions, p => p?.x ?? 0),
		Float64Array.from(positions, p => p?.y ?? 0),
		Uint8Array.from(positions, p => p != null),
		positions.length
	];
}
