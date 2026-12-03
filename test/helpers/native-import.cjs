'use strict';

// Load an ESM module via Node's native ESM loader, bypassing Vitest's
// module transform without relying on require(esm) (Node 22.12+).
module.exports = function nativeImport(url) {
	return import(url);
};
