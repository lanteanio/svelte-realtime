# First run

Run the [example scaffold](../README.md#quick-start) in a new directory. The CLI checks the native addon and builds the application before it prints the development command.

## Example output

```text
Checking Node, OS, architecture, libc, and uWebSockets.js
preflight OK - Node, platform/libc, and the pinned native addon are ready.
Building the production app
Production build verified
Verified. cd my-app && npm run dev
First browser connection (expected until authentication is replaced):
[SR-ONBOARD-001] Scaffold authentication is still permissive: Every connection receives a random UUID. Replace upgrade() in src/hooks.ws.ts and delete SCAFFOLD_PLACEHOLDER before deployment.
```

The authentication warning is expected until you replace the example identity. Before deploying, authenticate the connection in `upgrade()` in `src/hooks.ws.ts` and remove `SCAFFOLD_PLACEHOLDER`. If native preflight or the production build fails, fix the reported error before starting the server.
