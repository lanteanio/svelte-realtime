<script>
  import { notes } from '$live/notes';

  let { noteId } = $props();
  const doc = $derived(notes.doc(noteId));
  const text = $derived(doc.text('body'));
  $effect(() => {
    const current = doc;
    return () => current.destroy();
  });

  let field;
  let known = '';        // the shared text when the field last matched it
  let missed = [];       // changes of others while an input method composes
  let latest = '';       // the shared text after those changes
  let composing = false;

  // The part in which two texts differ. An emoji has two halves, and both
  // stay on the same side of the cut.
  function difference(from, to) {
    const shorter = Math.min(from.length, to.length);
    let start = 0;
    while (start < shorter && from[start] === to[start]) start++;
    if (/[\ud800-\udbff]/.test(from[start - 1] ?? '')) start--;
    let same = 0;
    while (same < shorter - start && from.at(-1 - same) === to.at(-1 - same)) same++;
    if (/[\udc00-\udfff]/.test(from[from.length - same] ?? '')) same--;
    return { start, end: from.length - same, content: to.slice(start, to.length - same) };
  }

  // Where a range is after the change of somebody else.
  function follow(range, change) {
    const move = (position, stay) => {
      if (position < change.start || (stay && position === change.start)) return position;
      if (position < change.end) return change.start + change.content.length;
      return position + change.content.length - (change.end - change.start);
    };
    return { start: move(range.start, range.start === range.end), end: move(range.end, true) };
  }

  // The user typed: send only what changed.
  function edited() {
    if (composing) return;
    // A cancelled composition has no edit to locate the caret.
    if (field.value === known && missed.length) {
      const range = { start: field.selectionStart, end: field.selectionEnd };
      const { start, end } = missed.reduce(follow, range);
      field.value = known = latest;
      field.setSelectionRange(start, end);
      missed = [];
      return;
    }
    const { content, ...own } = difference(known, field.value);
    const { start, end } = missed.reduce(follow, own);
    if (end > start || content) {
      doc.transact(() => {
        if (end > start) text.delete(start, end - start);
        if (content) text.insert(start, content);
      });
    }
    if (missed.length) {
      field.value = text.value;
      field.setSelectionRange(start + content.length, start + content.length);
    }
    missed = [];
    known = latest = text.value;
  }

  // The text changed: show it and keep the caret and the selection.
  function show(value) {
    if (composing) {
      missed.push(difference(latest, value));
      latest = value;
      return;
    }
    if (field.value !== value) {
      const change = difference(field.value, value);
      const { start, end } = follow({ start: field.selectionStart, end: field.selectionEnd }, change);
      field.value = value;
      if (document.activeElement === field) field.setSelectionRange(start, end);
    }
    missed = [];
    known = latest = value;
  }
  $effect(() => show(text.value));
</script>

<textarea
  bind:this={field}
  disabled={!doc.access?.write}
  oninput={edited}
  oncompositionstart={() => (composing = true)}
  oncompositionend={() => { composing = false; edited(); }}
></textarea>
