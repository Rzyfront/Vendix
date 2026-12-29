import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import AdmZip = require('adm-zip');
import * as ts from 'typescript';

/**
 * u5-15 · La imagen del backend se compila con swc, que envuelve los
 * `import * as x` como hace TypeScript con `esModuleInterop`. Con ese
 * envoltorio `new AdmZip()` fallaba («is not a constructor») y el worker no
 * podía abrir ningún .xlsx; Jest, sin el envoltorio, no lo veía.
 */
describe('zip-guard compilado como en la imagen', () => {
  it('abre un libro con el envoltorio de módulos de la imagen', () => {
    const { outputText } = ts.transpileModule(readFileSync(join(__dirname, 'zip-guard.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    const compiled = { exports: {} as typeof import('./zip-guard') };
    new Function('exports', 'require', 'module', outputText)(compiled.exports, require, compiled);

    const book = new AdmZip();
    book.addFile('xl/workbook.xml', Buffer.from('<workbook/>'));
    book.addFile('xl/worksheets/sheet1.xml', Buffer.from('<worksheet/>'));

    expect(() => compiled.exports.assertWorkbookFits(book.toBuffer())).not.toThrow();
  });
});
