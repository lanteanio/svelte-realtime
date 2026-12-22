# Tauri and Capacitor

A hosted SvelteKit page can open a WebSocket from a webview just as it does in a browser. The server still handles SSR and live functions. Bundling a static frontend lets the app start offline, but live calls still need a running server.

## Capacitor

Use `server.url` only for a [development preview with live reload](https://capacitorjs.com/docs/config). Before shipping, remove this setting and point `webDir` at your built web assets.

**`capacitor.config.ts`**

```ts
import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.example.app',
  appName: 'My App',
  server: {
    url: 'https://dev.example.com'
  }
};

export default config;
```

## Tauri

Use the [Tauri 2 build options](https://v2.tauri.app/reference/config/#buildconfig) in `src-tauri/tauri.conf.json`. Set `devUrl` to your running development server. To load your hosted app in a release build, set `frontendDist` to its HTTPS URL.

```json
{
  "identifier": "com.example.app",
  "build": {
    "devUrl": "http://localhost:5173",
    "frontendDist": "https://app.example.com"
  }
}
```

Replace the example URL with your deployment. Loading that URL gives the page no native permissions by default. To expose a native command, a [Tauri capability](https://v2.tauri.app/security/capabilities/) must match the webview, list the hosted URL under `remote.urls` and grant the relevant permission. All content served from a matching URL gets that access. Limit the list to your own origin and the commands the app needs.

For a bundled frontend, follow the [Tauri SvelteKit setup](https://v2.tauri.app/start/frontend/sveltekit/) and use a local build directory instead.
