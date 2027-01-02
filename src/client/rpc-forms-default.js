// @ts-check
// Brings rpc-forms.js to every import that no build has looked at. A build puts
// null here and adds rpc-forms.js to the pages that name one of its methods.
export { __addForms as addByDefault } from './rpc-forms.js';
