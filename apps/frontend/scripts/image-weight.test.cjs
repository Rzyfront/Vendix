// Ninguna imagen del frontend pesa más de 300 KB.
// Uso: node --test apps/frontend/scripts/image-weight.test.cjs
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const KB = 1024;
const LIMIT = 300 * KB;
const IMAGE = /\.(png|jpe?g|webp|avif|gif|svg|ico|bmp|tiff?)$/i;

// Respaldo en PNG de una foto que se sirve en WebP: solo la baja un navegador que
// no lea WebP. En PNG, bajar de 300 KB la dejaría con manchas o borrosa.
const BACKUP = 'respaldo PNG de una foto que se sirve en WebP';
const industry = (name, kb) => [`src/assets/images/industries/${name}.png`, { kb, why: BACKUP }];
/** Excepciones: cada una con su propio tope en KB y su motivo. */
const EXCEPTIONS = new Map([
  industry('consultoria', 390),
  industry('gym', 480),
  industry('manufactura', 440),
  industry('obra', 530),
  industry('restaurant', 450),
  industry('retail', 450),
  industry('services', 470),
  ['src/assets/vex/vexicon.png', { kb: 330, why: 'original de Vex a 1254 px; ninguna pantalla lo carga' }],
]);

const images = ['public', 'src'].flatMap((dir) =>
  fs
    .readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && IMAGE.test(entry.name))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')),
);
const weight = (file) => fs.statSync(path.join(root, file)).size;

test('ninguna imagen pesa más de 300 KB', () => {
  assert.ok(images.length > 50, `solo se encontraron ${images.length} imágenes`);
  const heavy = images
    .filter((file) => weight(file) > (EXCEPTIONS.has(file) ? EXCEPTIONS.get(file).kb * KB : LIMIT))
    .map((file) => `${file}: ${Math.ceil(weight(file) / KB)} KB`);
  assert.deepEqual(heavy, [], 'Comprime la imagen o redúcela al doble del tamaño en que se muestra.');
});

test('las excepciones existen, tienen motivo y siguen haciendo falta', () => {
  for (const [file, { why }] of EXCEPTIONS) {
    assert.ok(images.includes(file), `${file} ya no existe: quita la excepción`);
    assert.ok(why, file);
    assert.ok(weight(file) > LIMIT, `${file} ya pesa menos de 300 KB: quita la excepción`);
    if (why === BACKUP) assert.ok(images.includes(file.replace(/\.png$/, '.webp')), `${file} se quedó sin su WebP`);
  }
});
