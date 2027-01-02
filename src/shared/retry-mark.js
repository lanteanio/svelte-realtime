// @ts-check
/**
 * Before the offline queue sends calls it asks the server under this path for a
 * mark, which it gives back when it has to send one of them again. The server
 * tells from it, by its own clock, whether it would still know of the first time.
 */
export const RETRY_MARK_PATH = '__offline/mark';
