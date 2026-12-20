# Manual optimistic rollback

On `crud`, `latest`, `set`, `presence` and `cursor` streams,
`stream.optimistic(event, data)` applies the change immediately and returns
a rollback function. Call it before or after
a server event. In a browser, both the edit and the rollback publish any server
frames already received before changing the view.

Rollback removes your edit and keeps accepted updates. For example, start with
A, create B locally, then receive C from the server. Rolling back B leaves A
and C. See [optimistic updates](optimistic-updates.md) for merge rules and
automatic rollback.

## Presence and cursors

While a local join or cursor move is pending, the client can update another
member's row without rebuilding the roster. A server update for the edited
key supersedes the local edit once accepted. A stale update leaves it in place.
Removing a member can move the last row into the vacated slot, so use each
row's `key` to identify it across updates.

## Capped lists

On keyed lists, rollback starts with the current server window. Surviving local
edits keep their original positions. The newest write to a key wins. The cap
applies last.

For a CRUD list with room for two rows, start with A and B.

1. Hide B locally and add D locally.
2. Receive C from the server. The server window now contains B and C.
3. Roll back D. Only C is visible because B is still hidden.
4. Roll back the delete. The view shows B and C.

An evicted server row can return through a subsequent server write or snapshot.
A full loader or hydration snapshot supersedes earlier manual changes. The
stream keeps one authoritative window and retains its sequence for reconnects.

## Rollback handles

In runtimes with `FinalizationRegistry`, garbage collection compacts edits
whose rollback handles the application discarded. In older runtimes, the
stream tracks those edits until rollback, a superseding server update or an
authoritative snapshot.
