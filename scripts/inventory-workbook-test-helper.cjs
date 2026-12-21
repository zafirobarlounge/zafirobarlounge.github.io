const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const compile = (file) => ts.transpileModule(readFileSync(`src/admin/inventory/${file}.ts`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const domain = { exports: {} };
vm.runInNewContext(compile('inventory.domain'), domain);
const sandbox = {
  exports: {},
  require: (name) => name === './inventory.domain' ? domain.exports : require(name),
  crypto: require('node:crypto').webcrypto, ArrayBuffer, Uint8Array, Map, Set, Number, String, Object,
};
vm.runInNewContext(compile('inventory-import'), sandbox);
module.exports = { ...sandbox.exports, buildInventoryMenuRecipeRows: domain.exports.buildInventoryMenuRecipeRows };
