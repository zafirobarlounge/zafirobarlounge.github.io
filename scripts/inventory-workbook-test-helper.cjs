const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const source = ts.transpileModule(readFileSync('src/admin/inventory/inventory-import.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const sandbox = { exports: {}, require, crypto: require('node:crypto').webcrypto, ArrayBuffer, Uint8Array, Map, Set, Number, String, Object };
vm.runInNewContext(source, sandbox);
module.exports = sandbox.exports;
