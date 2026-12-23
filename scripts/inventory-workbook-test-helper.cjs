const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const compile = (file) => ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const recipeOptions = { exports: {} };
vm.runInNewContext(compile('src/shared/operations/recipeOptions.ts'), recipeOptions);
const loadRecipeOptions = (name) => name.endsWith('recipeOptions') ? recipeOptions.exports : require(name);
const domain = { exports: {}, require: loadRecipeOptions };
vm.runInNewContext(compile('src/admin/inventory/inventory.domain.ts'), domain);
const sandbox = {
  exports: {},
  require: (name) => name === './inventory.domain' ? domain.exports : loadRecipeOptions(name),
  crypto: require('node:crypto').webcrypto, ArrayBuffer, Uint8Array, Map, Set, Number, String, Object,
};
vm.runInNewContext(compile('src/admin/inventory/inventory-import.ts'), sandbox);
module.exports = { ...recipeOptions.exports, ...sandbox.exports, buildInventoryMenuRecipeRows: domain.exports.buildInventoryMenuRecipeRows };
