# Binary RPC

Use `live.binary()` to send raw binary data (file uploads, images, protobuf) over WebSocket without base64 encoding.

```js
// src/live/upload.js
import { live } from 'svelte-realtime/server';

export const uploadAvatar = live.binary(live.scoped(live.access.owner(), async (ctx, buffer, filename) => {
  const key = `avatars/${ctx.user.id}/${crypto.randomUUID()}`;
  await storage.put(key, buffer);
  return { url: `/${key}`, name: filename };
}), { maxSize: 512 * 1024 }); // reject payloads over 512 KB (default: 10 MB)
```

The server chooses where the file goes, and the name from the browser is only a label. A path built from that name could contain `../` or hit another file.

`maxSize` is a number of bytes above 0 or `Infinity`. Anything else, such as `'512KB'` or the `NaN` that a missing environment variable gives, throws when the file loads.

A binary call travels as one WebSocket frame. The adapter checks the whole frame, including its header, against `websocket.maxPayloadLength` (1 MiB by default) before the RPC runs. A larger frame closes the connection: the call and every other pending call reject with `DISCONNECTED`, and `maxSize` never gets to answer. For larger files use [uploads](uploads.md), or raise `maxPayloadLength` above your `maxSize`.

```svelte
<script>
  import { uploadAvatar } from '$live/upload';

  async function handleFile(e) {
    const file = e.target.files[0];
    const buffer = await file.arrayBuffer();
    const { url } = await uploadAvatar(buffer, file.name);
  }
</script>

<input type="file" accept="image/*" onchange={handleFile} />
```

Declare `live.binary(...)` in the file under `src/live` that exports it, outside other wrappers such as `live.scoped` or `live.rateLimit`. `live.public` and `live.deprecate` can go around it. Inside another wrapper the binary function refuses every call, and the build warns about such an export.

The wire format uses a compact binary frame: `0x00` marker byte + uint16 BE header length + JSON header + raw binary payload. This avoids base64 overhead entirely.

The client copies only the bytes in the supplied view into a frame owned by
that call. Concurrent calls keep separate frames, even if a transport queues
them or retains them after sending.
