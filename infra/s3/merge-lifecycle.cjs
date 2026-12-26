#!/usr/bin/env node
// Agrega o quita UNA regla de vencimiento sin tocar las demás (put-bucket-lifecycle-configuration
// reemplaza la lista completa). No usa AWS: lee y escribe archivos.
// Uso: node merge-lifecycle.cjs add <reglas-actuales.json> <regla.json> | remove <reglas-actuales.json> <regla.json>
'use strict';
const fs = require('node:fs');

function merge(action, current, rule) {
  if (!['add', 'remove'].includes(action)) throw new Error('Usa add o remove.');
  const prefix = rule?.Filter?.Prefix;
  // Sin carpeta, la regla borraría todo el bucket.
  if (!rule?.ID || !/^tmp\/[^/]+\/$/.test(prefix ?? '')) throw new Error('La regla debe limitarse a una carpeta de tmp/.');
  const others = (current?.Rules ?? []).filter((item) => item.ID !== rule.ID);
  return { Rules: action === 'add' ? [...others, rule] : others };
}

if (require.main === module) {
  const [action, currentFile, ruleFile] = process.argv.slice(2);
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(JSON.stringify(merge(action, read(currentFile), read(ruleFile)), null, 2));
}

module.exports = { merge };
