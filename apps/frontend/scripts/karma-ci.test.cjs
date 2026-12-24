// Las pruebas de pantallas no se cortan por una pausa de Chrome.
// Uso: node --test apps/frontend/scripts/karma-ci.test.cjs   (solo lee la configuración)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const configure = require('../karma.conf.js');

function settings(ci) {
  const previous = process.env.CI;
  if (ci) process.env.CI = 'true';
  else delete process.env.CI;
  try {
    let result;
    configure({ set: (value) => { result = value; } });
    return result;
  } finally {
    if (previous === undefined) delete process.env.CI;
    else process.env.CI = previous;
  }
}

test('Karma aguanta una pausa larga de Chrome (5 s por defecto la cortaba)', () => {
  assert.ok(settings(true).pingTimeout >= 30_000);
});

test('en CI no se pinta el informe visual, que frenaba las últimas pruebas', () => {
  assert.deepEqual(settings(true).reporters, ['progress']);
});

test('fuera de CI el informe visual sigue igual', () => {
  assert.deepEqual(settings(false).reporters, ['progress', 'kjhtml']);
});
