'use strict';
// QUI-1444 — ningún botón de imprimir se salta Vendix Print sin que alguien lo decida.
//
// Un documento sale por la impresora de la tienda si pasa por `DocumentPrintService`
// diciendo qué es (`printViaGateway`, `resolveAndPrint`, `printGatewayBatch`, o
// `direct` en `print` y `printGatewayHtml`). Lo que abre siempre el cuadro del
// navegador debe estar en PERMITIDOS, con su motivo.
//
//   node --test apps/frontend/scripts/print-buttons.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.resolve(__dirname, '../src/app');

/** Archivo → cuántas veces abre el navegador y por qué está bien. */
const PERMITIDOS = require('./print-buttons.permitidos.json');

const files = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full);
    return /\.(ts|html)$/.test(entry.name) && !entry.name.endsWith('.spec.ts') ? [full] : [];
  });

const withoutComments = (code) =>
  code.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

/** Los argumentos de la llamada que empieza en `open`, contando paréntesis. */
function callArguments(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1);
}

/** Llamadas que abren el cuadro del navegador sin preguntar por la impresora. */
function browserPrints(source) {
  const code = withoutComments(source);
  const calls = [];
  // window.print(), iframe.contentWindow?.print(), view.print()…
  for (const m of code.matchAll(/\b(?:\w*[wW]indow|\w*[wW]in|\w*[vV]iew|self|globalThis)\s*(?:\?\.|!?\.)\s*print\s*\(\s*\)/g)) {
    calls.push(m[0]);
  }
  for (const m of code.matchAll(/\.(printHtmlDocument|printGatewayHtml|print)\s*\(/g)) {
    const args = callArguments(code, m.index + m[0].length - 1);
    if (m[1] === 'print' && !/^\s*\{[\s\S]*\bdocument\s*:/.test(args)) continue;
    if (!/\bdirect\s*:/.test(args)) calls.push(m[0]);
  }
  return calls;
}

test('reconoce un botón que se salta Vendix Print', () => {
  assert.equal(browserPrints('iframe.contentWindow?.print();').length, 1);
  assert.equal(browserPrints('window.print();').length, 1);
  assert.equal(browserPrints("this.documentPrint.print({ document: 'x', body: f(a) });").length, 1);
  assert.equal(browserPrints('this.documentPrint.printGatewayHtml(html, 1);').length, 1);
  assert.equal(
    browserPrints("this.documentPrint.print({ document: 'x', body: f(a), direct: { document: 'layaway' } });").length,
    0,
  );
  assert.equal(browserPrints('// window.print();\nthis.reportPrint.print(report);').length, 0);
});

test('todos los botones de imprimir pasan por la impresora configurada', () => {
  const found = {};
  for (const file of files(APP)) {
    const count = browserPrints(fs.readFileSync(file, 'utf8')).length;
    if (count) found[path.relative(APP, file).split(path.sep).join('/')] = count;
  }
  const extra = Object.entries(found)
    .filter(([file, count]) => count > (PERMITIDOS[file]?.veces ?? 0))
    .map(([file, count]) => `  ${file}: ${count} (permitidas: ${PERMITIDOS[file]?.veces ?? 0})`);
  assert.equal(
    extra.length,
    0,
    'Hay impresiones que abren siempre el navegador y no usan la impresora de Vendix Print:\n' +
      `${extra.join('\n')}\n` +
      'Si es un documento de la tienda, imprímelo con DocumentPrintService (printViaGateway, o print con `direct`).\n' +
      'Si de verdad va en el navegador, agrégalo con su motivo a apps/frontend/scripts/print-buttons.permitidos.json.',
  );
  const stale = Object.keys(PERMITIDOS).filter((file) => (found[file] ?? 0) !== PERMITIDOS[file].veces);
  assert.deepEqual(stale, [], 'La lista de permitidos ya no coincide con el código: actualízala.');
});
