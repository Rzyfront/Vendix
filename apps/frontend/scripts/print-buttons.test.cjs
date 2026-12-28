'use strict';
// QUI-1444 — ningún botón de imprimir se salta Vendix Print sin que alguien lo decida.
//
// Un documento sale por la impresora de la tienda si pasa por `DocumentPrintService`
// diciendo qué es: `resolveAndPrint`, `printViaGateway` o `printGatewayBatch` con un
// formato que Vendix Print recibe, o `direct` en `print` y `printGatewayHtml`. Lo que
// abre siempre el cuadro del navegador debe estar en PERMITIDOS, con su motivo.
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

/** Los documentos que Vendix Print recibe del servidor: la misma lista que usa la web. */
const DIRECTOS = new Set(
  fs
    .readFileSync(path.join(APP, 'shared/services/vendix-print/direct-print.service.ts'), 'utf8')
    .match(/DIRECT_FORMATS[^=]*=\s*\[([\s\S]*?)\]/)[1]
    .match(/\w+(?=')/g),
);

/** Llamadas que abren el cuadro del navegador sin preguntar por la impresora. */
function browserPrints(source) {
  const code = withoutComments(source);
  const calls = [];
  // Cualquier `algo.print()` sin argumentos: window, un iframe, una ventana en `w`…
  // `this.print()` es un método de la propia pantalla.
  for (const m of code.matchAll(/([\w$]+)\s*(?:\)|\])?\s*(?:\?\.|!?\.)\s*print\s*(?:\?\.)?\(\s*\)/g)) {
    if (m[1] !== 'this') calls.push(m[0]);
  }
  // Sin llamarlo ahí mismo (`setTimeout(window.print, 0)`), con corchetes o por `execCommand`.
  for (const re of [
    /\b(?:window|contentWindow)\s*(?:\?\.|!?\.)\s*print\b(?!\s*(?:\?\.)?\()/g,
    /[\w$)\]]\s*(?:\?\.|!)?\s*\[\s*['"`]print['"`]\s*\]/g,
    /\bexecCommand\s*\(\s*['"`]print['"`]/g,
    // Un visor de PDF: la persona imprime desde ahí, siempre con el navegador.
    /<app-[\w-]*pdf-viewer\b/g,
  ]) {
    for (const m of code.matchAll(re)) calls.push(m[0]);
  }
  // Nombres con los que este archivo tiene a `DocumentPrintService`.
  const engines = new Set(
    [...code.matchAll(/([\w$]+)\s*(?::|=\s*(?:this\.)?(?:inject|injector\.get)\s*\()\s*DocumentPrintService\b/g)].map((m) => m[1]),
  );
  for (const m of code.matchAll(/([\w$]+)?\s*(?:\?\.|!?\.)\s*(printHtmlDocument|printGatewayHtml|printViaGateway|printGatewayBatch|print)\s*\(/g)) {
    const args = callArguments(code, m.index + m[0].length - 1);
    if (m[2] === 'printViaGateway' || m[2] === 'printGatewayBatch') {
      // Lo que no se puede leer aquí (una variable) también hay que revisarlo.
      const format = args.match(/\bformatType\s*:\s*['"](\w+)['"]/)?.[1];
      if (!DIRECTOS.has(format)) calls.push(m[0]);
      continue;
    }
    if (m[2] === 'print') {
      if (!args.trim()) continue;
      const isEngine = engines.has(m[1]) || /documentPrint/i.test(m[1] ?? '');
      if (!isEngine && !/^\s*\{[\s\S]*\bdocument\s*[:,}]/.test(args)) continue;
    }
    const direct = /\bdirect\s*(?:[,}]|:(?!\s*(?:undefined|null|false)\b))/;
    if (!direct.test(args)) calls.push(m[0]);
  }
  return calls;
}

test('reconoce un botón que se salta Vendix Print', () => {
  const count = (code) => browserPrints(code).length;
  assert.equal(count('iframe.contentWindow?.print();'), 1);
  assert.equal(count('window.print();'), 1);
  assert.equal(count("const w = window.open(''); w.print();"), 1);
  assert.equal(count('w!.print();'), 1);
  assert.equal(count("this.documentPrint.print({ document: 'x', body: f(a) });"), 1);
  assert.equal(count('this.documentPrint.print({ document, body });'), 1);
  assert.equal(count('documentPrint.print(request);'), 1);
  assert.equal(count('p = inject(DocumentPrintService); go() { this.p.print(request); }'), 1);
  assert.equal(count('this.documentPrint.printGatewayHtml(html, 1);'), 1);
  assert.equal(count("this.documentPrint.printViaGateway({ formatType: 'credit_note', documentId: 1 });"), 1);
  assert.equal(count("this.documentPrint.printViaGateway({ formatType: 'quotation', documentId: 1 });"), 0);
  assert.equal(count('this.documentPrint.printViaGateway({ formatType: format, documentId: 1 });'), 1);
  assert.equal(count("this.documentPrint.printViaGateway({ formatType: 'dispatch_note', documentId: 1 });"), 0);
  assert.equal(
    count("this.documentPrint.print({ document: 'x', body: f(a), direct: { document: 'layaway' } });"),
    0,
  );
  assert.equal(count('setTimeout(window.print, 0);'), 1);
  assert.equal(count("window['print']();"), 1);
  assert.equal(count("document.execCommand('print');"), 1);
  assert.equal(count("document.execCommand('copy'); const actions = ['print'];"), 0);
  assert.equal(count('<app-planilla-pdf-viewer [routeId]="1"></app-planilla-pdf-viewer>'), 1);
  assert.equal(count("this.documentPrint.print({ document: 'x', body, direct: undefined });"), 1);
  assert.equal(count("this.documentPrint.print({ document: 'x', body, direct });"), 0);
  assert.equal(count('// window.print();\nthis.reportPrint.print(report);\nthis.print();'), 0);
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
