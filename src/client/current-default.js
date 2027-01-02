// @ts-check
// Brings current.js to every import that no build has looked at. A build puts
// null here and adds current.js to the pages that read `.current`.
export { __addCurrent as addByDefault } from './current.js';
