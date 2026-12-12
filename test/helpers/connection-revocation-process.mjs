import { createTestServer } from 'svelte-adapter-uws/testing';
import { realtime } from '../../src/server.js';

const hooks = realtime({
	upgrade: () => ({ userId: 'alice', sessionId: 'second-process' }),
	revocation: {
		transport: {
			publish(command) { process.send(command); },
			subscribe(receive) {
				process.on('message', receive);
				return () => process.off('message', receive);
			}
		}
	}
});
const server = await createTestServer({ handler: hooks });
process.once('disconnect', async () => { await server.close(); });
process.send({ url: server.wsUrl });
