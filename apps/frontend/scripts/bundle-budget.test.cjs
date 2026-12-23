// Uso: node --test apps/frontend/scripts/bundle-budget.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkBudget } = require('./bundle-budget.cjs');

const chunk = (entryPoint, imports = [], inputs = {}) => ({
  entryPoint,
  imports: imports.map(([p, kind = 'import-statement']) => ({ path: p, kind })),
  inputs: Object.fromEntries(Object.entries(inputs).map(([k, bytesInOutput]) => [k, { bytesInOutput }])),
});
const build = (pageImports) => ({
  'main.js': chunk('src/main.ts', [['shared.js']]),
  'shared.js': chunk(undefined),
  'page.js': chunk('src/page.ts', pageImports),
  'page.mjs': chunk('src/page.ts'),
  'charts.js': chunk(undefined, [], { '../../node_modules/echarts/core.js': 9 }),
});
const run = (outputs, { limit_kB = 100, light = true, entries = ['src/page.ts'] } = {}) =>
  checkBudget({
    outputs,
    config: { pages: [{ name: 'P', limit_kB, entries, light }], forbidden_in_light_pages: ['node_modules/echarts/'] },
    sizeOf: () => 10_000,
    exists: () => true,
  })[0];

test('suma arranque y página una sola vez, sin contar lo que baja bajo demanda', () => {
  const row = run(build([['shared.js'], ['charts.js', 'dynamic-import']]));
  assert.equal(row.kB, 30);
  assert.deepEqual(row.problems, []);
});

test('falla si la página pasa el límite', () => {
  assert.match(run(build([['shared.js']]), { limit_kB: 29 }).problems[0], /30 kB.*29 kB/);
});

test('falla si una página liviana vuelve a cargar gráficos; el panel sí puede', () => {
  assert.match(run(build([['charts.js']])).problems[0], /echarts/);
  assert.deepEqual(run(build([['charts.js']]), { light: false }).problems, []);
});

test('falla si la pantalla medida ya no existe', () => {
  assert.match(run(build([]), { entries: ['src/otra.ts'] }).problems[0], /no encontré src\/otra\.ts/);
});

test('las pantallas configuradas existen y cubren tienda, ingreso y panel', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'bundle-budget.json'), 'utf8'));
  for (const { entries } of config.pages) {
    for (const entry of entries) assert.ok(fs.existsSync(path.join(__dirname, '..', entry)), entry);
  }
  assert.match(config.pages.map((p) => p.name).join(), /Tienda.*Ingreso.*Panel/);
});
