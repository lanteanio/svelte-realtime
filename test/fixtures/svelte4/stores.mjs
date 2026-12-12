import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { __stream, configure } from 'svelte-realtime/client';
import { connect } from 'svelte-adapter-uws/client';

configure({ resumeGraceMs: 0 });

const stream = __stream('fixture/rows', { merge: 'crud' });
stream.hydrate([{ id: 1, value: 4 }]);
assert.deepEqual(get(stream), [{ id: 1, value: 4 }]);
const doubled = stream.map((row) => row.value * 2);
assert.deepEqual(get(doubled), [8]);
stream.hydrate([{ id: 1, value: 7 }]);
assert.deepEqual(get(stream), [{ id: 1, value: 7 }]);
assert.deepEqual(get(doubled), [14]);
assert.equal(stream.rune(), stream);
assert.deepEqual(stream.current, [{ id: 1, value: 7 }]);
assert.deepEqual(doubled.current, [14]);
assert.deepEqual([stream.hasMore, stream.cursor, stream.canUndo, stream.canRedo], [false, null, false, false]);
stream.enableHistory();
stream.optimistic('created', { id: 2, value: 9 });
assert.deepEqual([stream.canUndo, stream.canRedo], [true, false]);
stream.undo();
assert.deepEqual([stream.canUndo, stream.canRedo], [false, true]);
stream.redo();
assert.deepEqual([stream.canUndo, stream.canRedo], [true, false]);
await Promise.resolve();
connect().close();
console.log('Svelte 4 store subscribe, hydrate, map, current and controls passed');
