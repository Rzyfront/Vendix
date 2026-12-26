#!/usr/bin/env node
// Límite de peso por pantalla: suma lo que el navegador baja para abrirla (arranque + diseño +
// página, comprimido con Brotli) y falla si pasa el límite o si la tienda o el ingreso vuelven a
// arrastrar gráficos, mapas o DIAN. Límites en bundle-budget.json.
// Uso: ng build --configuration production --stats-json && node scripts/bundle-budget.cjs <carpeta del build>
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

/** Archivos que se cargan sí o sí con `roots`; los `import()` quedan fuera. */
function staticClosure(outputs, roots) {
  const seen = new Set();
  const queue = [...roots];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file) || !outputs[file]) continue;
    seen.add(file);
    for (const dep of outputs[file].imports ?? []) {
      if (dep.kind === 'import-statement') queue.push(dep.path);
    }
  }
  return seen;
}

function findEntry(outputs, entry, exists) {
  // El build también emite archivos de servidor (.mjs) con la misma entrada.
  return Object.keys(outputs).find(
    (file) => file.endsWith('.js') && outputs[file].entryPoint === entry && exists(file),
  );
}

function checkBudget({ outputs, config, sizeOf, exists }) {
  const main = findEntry(outputs, 'src/main.ts', exists);
  if (!main) throw new Error('No encontré src/main.ts en stats.json: compila con --stats-json.');
  return config.pages.map((page) => {
    const problems = [];
    const roots = [main];
    for (const entry of page.entries) {
      const file = findEntry(outputs, entry, exists);
      // Sin esto, mover un archivo dejaría el control en verde sin medir nada.
      if (file) roots.push(file);
      else problems.push(`no encontré ${entry}; actualiza bundle-budget.json`);
    }
    const files = staticClosure(outputs, roots);
    const kB = Math.round([...files].reduce((sum, file) => sum + sizeOf(file), 0) / 1000);
    if (kB > page.limit_kB) problems.push(`pesa ${kB} kB y el límite es ${page.limit_kB} kB`);
    if (page.light) {
      const inputs = [...files].flatMap((file) =>
        Object.entries(outputs[file].inputs ?? {}).filter(([, i]) => i.bytesInOutput > 0).map(([name]) => name));
      for (const pattern of config.forbidden_in_light_pages) {
        const hit = inputs.find((name) => name.includes(pattern));
        if (hit) problems.push(`carga código que no usa: ${hit}`);
      }
    }
    return { name: page.name, kB, limit_kB: page.limit_kB, files: files.size, problems };
  });
}

function main(dist) {
  const stats = path.join(dist, 'stats.json');
  if (!fs.existsSync(stats)) {
    console.error(`No existe ${stats}. Compila con --stats-json.`);
    return 2;
  }
  const browser = path.join(dist, 'browser');
  const sizes = new Map();
  const sizeOf = (file) => {
    if (!sizes.has(file)) {
      // Calidad 5: parecida a la que usa CloudFront al vuelo.
      sizes.set(file, zlib.brotliCompressSync(fs.readFileSync(path.join(browser, file)), {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
      }).length);
    }
    return sizes.get(file);
  };
  const rows = checkBudget({
    outputs: JSON.parse(fs.readFileSync(stats, 'utf8')).outputs,
    config: JSON.parse(fs.readFileSync(path.join(__dirname, 'bundle-budget.json'), 'utf8')),
    sizeOf,
    exists: (file) => fs.existsSync(path.join(browser, file)),
  });
  console.table(rows.map(({ problems, ...row }) => ({ ...row, ok: problems.length === 0 })));
  const failures = rows.flatMap((row) => row.problems.map((p) => `${row.name}: ${p}`));
  for (const failure of failures) console.error(`✗ ${failure}`);
  if (failures.length) {
    console.error('Importa cada pieza desde su archivo (no desde shared/components/index.ts) y usa @defer o import() para lo pesado.');
  }
  return failures.length ? 1 : 0;
}

if (require.main === module) process.exit(main(path.resolve(process.argv[2] ?? 'dist/vendix')));
module.exports = { checkBudget, staticClosure };
