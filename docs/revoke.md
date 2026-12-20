# Disconnecting live connections

Authorize `live.revoke` on the server and choose the connections to close.

| Target | Connections |
| --- | --- |
| `{ userId, tenantId }` | All tabs and devices for that user in the tenant |
| `{ sessionId, tenantId }` | One session in the tenant |
| `{ tenantId }` | Everyone in the tenant |

**Leaving out `tenantId` on a user or session target matches across tenants.**

To close Alice's other sessions in Acme and keep the current one open, call `await live.revoke({ userId: 'alice', tenantId: 'acme' }, { reason: 'replaced', excludeSessionId: 'current' })`.

The client receives close code 4403 and one of `session_revoked`, `user_banned`, `tenant_suspended`, `replaced` or `policy`. The default is `tenant_suspended` for a tenant target and `session_revoked` otherwise. The adapter stops automatic reconnects and the client `revoked` store reports the code and reason.

Invalidate credentials separately before calling this method. A page reload or pending handshake can still open a connection. Check credentials on upgrade and again at open when they may have changed.

Export `init`, `open`, `close` and `shutdown` from the same `realtime()` instance. Registration uses the push extractors (`user_id` or `userId`, and `session_id` or `sessionId`) and your tenant resolver.

For other fields such as `id`, configure `live.configurePush({ identify: ws => ws.getUserData().id })`. Keep those lookups stable for the connection lifetime. After `live.forget()` removes indexed identities, a later revoke looks up only the necessary fields on still-open sockets.

Unresolvable identities cannot match. At `MAX_PUSH_REGISTRY` tracked connections the server warns once and closes every further identified connection with code 1013 until others close, because it could not revoke a connection it does not track.

Workers sharing `platform.processId` receive commands over a process-local channel after `init` or `open`. Export `init` even on workers without clients. For separate processes configure `realtime({ revocation: { transport } })` everywhere.

The application topic bus does not carry these private commands. Use a trusted, server-only transport whose `publish(command)` broadcasts the full command to peers and whose `subscribe(receive)` calls `receive(command)` on delivery. Return an unsubscribe function or a promise for it.

Initialization waits for that promise. Calling `live.configureRevocation({ transport })` directly replaces the listener immediately, and passing `null` clears it.

The result is `{ closed, relayed, reason }`. Only local closes count toward `closed`. A successful transport publish sets `relayed` to `true` even if a peer never receives the command. If the publish fails, the call rejects after the local closes.

Delivery is not durable. Each worker remembers the last 4,096 command IDs and can no longer detect a replay once it evicts an ID.
