// @ts-check
import { VIRTUAL_PREFIX } from './constants.js';

/** SvelteKit's module with the request store, private to it. */
export const KIT_SERVER = '@sveltejs/kit/internal/server';

/** Suffixes that tell the generated module of a live file who imports it on the server. */
export const SERVER_VARIANTS = ['?component', '?server', '?live'];

/** Files that SvelteKit runs only outside a page render, wherever they are. */
const SERVER_FILE = /\/\+(?:page|layout|server)(?:\.server)?\.[cm]?[jt]s$|\.(?:server|remote)\.[cm]?[jt]s$/;
/** The hooks and the folder for server code, as paths below src. */
const SERVER_PATH = /^(?:hooks(?:\.(?:server|client|ws))?\.[cm]?[jt]s$|lib\/server\/)/;

/**
 * The variant of a live module for a server file that imports it. A component
 * only runs in a render, a route, a hook or another live file never does. Any
 * other module may serve both and gets no suffix.
 * @param {string | undefined} importer
 * @param {string} srcDir - with forward slashes
 * @param {string} liveDir - with forward slashes
 */
export function _serverVariant(importer, srcDir, liveDir) {
	if (!importer || importer.startsWith(VIRTUAL_PREFIX)) return '';
	const file = importer.split('?')[0].replaceAll('\\', '/');
	if (file.endsWith('.svelte')) return '?component';
	if (file.startsWith(liveDir + '/')) return '?live';
	const inSrc = file.startsWith(srcDir + '/') && SERVER_PATH.test(file.slice(srcDir.length + 1));
	return SERVER_FILE.test(file) || inSrc ? '?server' : '';
}

/**
 * The module behind the stand-ins for live functions on the server. They would
 * be the bare handlers there, which run without ctx, middleware and guard.
 *
 * Outside a page render the call is refused. In a render the promise stays
 * open, because nobody may be there to handle a rejection: that of
 * `list().then(...)`, or of an async function the component does not await,
 * would end the server for everybody. A render that finishes can let go of
 * the pending call. With experimental.async, a top-level await outside a
 * boundary can keep the render and its request open until the server restarts.
 *
 * Svelte knows its component only until the first `await`. After it, the
 * request store of SvelteKit 2.56 and later says whether a page renders. The
 * store is private, so nothing here relies on it: without the module, the
 * function or the flag, a call that may belong to a render stays open too.
 * So does one without a request, because SvelteKit loads the modules of a page
 * outside of it, and a module may make the call at its top. Under Vitest there
 * is no SvelteKit around the call, so it is refused unless a component renders:
 * a test should fail with the reason and not run into its timeout. A function
 * that the test mocked under the path of the file is handed out as it is.
 * @param {{ major: number, minor: number } | null} kit - the installed SvelteKit, or null when it has no KIT_SERVER
 */
export function _generateServerCalls(kit) {
	const store = kit !== null && (kit.major > 2 || (kit.major === 2 && kit.minor >= 56));
	return `import { getAllContexts } from 'svelte';
${store ? `import * as kit from ${JSON.stringify(KIT_SERVER)};` : 'const kit = {};'}
const currentRequest = kit.try_get_request_store;
const told = new Set();
const cures = {
  live: "In another live file, import it by its path, such as './orders.js'. The _guard of its own file does not run then, so check the user where you use it.\\n  See: https://svti.me/ssr",
  test: "In a test, import the live file by its path to call the function, or replace it with vi.mock.\\n  See: https://svti.me/ssr"
};
const cure = "Call it in the browser (in a handler, in onMount, or behind browser from $app/environment), read a stream with .load(platform, { user }), or move what both sides need to src/lib/server.\\n  See: https://svti.me/ssr";

const inComponent = () => {
  try { getAllContexts(); return true; } catch { return false; }
};

// Whether a page renders: true, false, or null when nothing can tell.
const rendering = (from, request) => {
  if (from === 'component') return true;
  const state = request?.state;
  if (state?.is_in_remote_query || state?.is_in_remote_prerender) return false;
  if (inComponent()) return true;
  if (!currentRequest || !request || (state && state.is_in_render === undefined)) return from === '' ? null : false;
  return state?.is_in_render === true;
};

const pageOf = (request) => {
  try { return request.event.route.id || 'a page'; } catch { return 'or loaded a page'; }
};

// Under Vitest only: what a test put in the place of a live function, by a mock
// of its file or a spy on it. Every live function has a mark such as __isLive,
// and an automatic mock keeps it. Reading fails while the file still runs.
const mocked = (read) => {
  try {
    const value = read();
    return value && (value._isMockFunction || !Object.keys(value).some((key) => key.startsWith('__is'))) ? value : undefined;
  } catch { return undefined; }
};

export const mockOr = (read, call) => mocked(read) ?? Object.assign((...args) => (mocked(read) ?? call)(...args), call);

export const refuse = (path, from) => {
  const call = () => {
    const request = currentRequest?.();
    if (rendering(from, request) !== false) {
      const page = pageOf(request);
      const key = path + ' ' + page;
      if (!told.has(key)) {
        told.add(key);
        console.warn("[svelte-realtime] '" + path + "' was called while the server rendered " + page + ", where no middleware and no guard would run. It gets no answer there: the page is sent without its data, and a page that awaits it before it can render is never sent. " + cure);
      }
      return new Promise(() => {});
    }
    const error = new Error("[svelte-realtime] '" + path + "' was called on the server, where no middleware and no guard would run. " + (cures[from] ?? cure));
    console.error(error.message);
    const answer = Promise.reject(error);
    answer.catch(() => {}); // A call that nobody awaits must not end the server.
    return answer;
  };
  call.fresh = call;
  call.with = () => call;
  // The browser sends it once the page is there. Elsewhere nobody would.
  call.send = call.fireAndForget = () => {
    if (rendering(from, currentRequest?.()) !== true) call();
  };
  call.createOptimistic = (...args) => args.length === 2 ? call : call();
  return call;
};
`;
}
