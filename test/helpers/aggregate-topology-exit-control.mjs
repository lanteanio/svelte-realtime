import { isMainThread } from 'node:worker_threads';

// Keep the helper process healthy while its native worker exits unsuccessfully.
if (!isMainThread) process.exitCode = 23;
