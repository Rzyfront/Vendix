// Jest corre en CommonJS y estas librerías solo publican ESM (Node las carga
// con `require` sin problema). Solo cambia el formato de los módulos.
const ts = require('typescript');

module.exports = {
  process: (source, fileName) => ({
    code: ts.transpileModule(source, {
      fileName,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText,
  }),
};
