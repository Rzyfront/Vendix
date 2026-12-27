#!/usr/bin/env node
/**
 * QUI-1446 · Cambia los dibujos del muñequito de Vex sin tocar código.
 *
 *   node scripts/vex-dibujos.cjs <carpeta con los PNG>
 *
 * Los PNG van a 780×1120 con fondo transparente y se llaman como en NOMBRES
 * (por ejemplo `trabajando-1.png`). Solo cambia los que estén en la carpeta.
 */
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const DESTINO = path.join(__dirname, '../apps/frontend/src/assets/vex/fab');
const serie = (nombre) => [1, 2, 3, 4, 5].map((n) => `${nombre}-${n}`);
const NOMBRES = [
  ...serie('trabajando'),
  ...serie('listo'),
  'te-necesito',
  'no-pude-terminar',
  ...serie('vex'),
  'vex-saludo',
];
const ORIGINAL = { width: 780, height: 1120 };
/** Nítido en «Extra grande» también en pantallas de triple densidad. */
const SALIDA = { width: 312, height: 448 };

async function main() {
  const carpeta = process.argv[2];
  if (!carpeta) throw new Error('Falta la carpeta con los PNG.');
  const presentes = NOMBRES.filter((nombre) =>
    fs.existsSync(path.join(carpeta, `${nombre}.png`)),
  );
  if (!presentes.length)
    throw new Error(`No hay ningún PNG esperado: ${NOMBRES.join(', ')}.`);

  // Se revisan todos antes de cambiar alguno.
  const errores = [];
  for (const nombre of presentes) {
    const { width, height, hasAlpha } = await sharp(
      path.join(carpeta, `${nombre}.png`),
    ).metadata();
    if (width !== ORIGINAL.width || height !== ORIGINAL.height)
      errores.push(`${nombre}.png mide ${width}×${height}, no 780×1120.`);
    if (!hasAlpha) errores.push(`${nombre}.png no tiene fondo transparente.`);
  }
  if (errores.length) throw new Error(errores.join('\n'));

  for (const nombre of presentes) {
    await sharp(path.join(carpeta, `${nombre}.png`))
      .resize(SALIDA)
      .webp({ quality: 88 })
      .toFile(path.join(DESTINO, `${nombre}.webp`));
    console.log(`✓ ${nombre}`);
  }
  const faltan = NOMBRES.filter((nombre) => !presentes.includes(nombre));
  if (faltan.length) console.log(`Sin cambios: ${faltan.join(', ')}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
