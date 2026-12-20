# Tauri and Capacitor

svelte-realtime works with Tauri and Capacitor without any static build or architectural changes.

Point the webview at your live SvelteKit URL. The server still handles SSR, and the app keeps its WebSocket hydration, live stores and RPCs. The native wrapper gives you access to the camera, push notifications, filesystem and other platform APIs.

**Capacitor** - `capacitor.config.ts`:

```ts
import { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.example.app',
  appName: 'My App',
  server: {
    url: 'https://yourapp.com'
  }
};

export default config;
```

**Tauri 2** (`tauri.conf.json`)

```json
{
  "build": {
    "devUrl": "https://yourapp.com",
    "frontendDist": "https://yourapp.com"
  }
}
```

The webview loads your server directly. No static adapter, no URL configuration in the client, nothing special in your SvelteKit code.
