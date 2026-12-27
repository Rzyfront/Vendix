#!/usr/bin/env node
// Agrega o quita NUESTRO permiso en la política actual del bucket, sin tocar los demás.
//   node merge-bucket-policy.cjs add actual.json permiso.json > nueva.json
//   node merge-bucket-policy.cjs remove actual.json > nueva.json
// No llama a AWS. `actual.json` es la política tal como la devuelve AWS; si el
// bucket no tiene política, usa un archivo con {}.
const fs = require('node:fs');

const SID = 'PublicImagesReadFromCloudFront';

function assertSafe(statement) {
  const text = JSON.stringify(statement);
  if (/__[A-Z_]+__/.test(text)) throw new Error('Faltan valores por reemplazar en el permiso.');
  const arn = statement.Condition?.StringEquals?.['AWS:SourceArn'];
  const ok = statement.Sid === SID && statement.Effect === 'Allow'
    && statement.Action === 's3:GetObject'
    && /^arn:aws:s3:::[a-z0-9.-]+\/public\/img\/\*$/.test(statement.Resource)
    && statement.Principal?.Service === 'cloudfront.amazonaws.com' && Object.keys(statement.Principal).length === 1
    && /^arn:aws:cloudfront::\d{12}:distribution\/[A-Z0-9]+$/.test(arn ?? '');
  if (!ok) throw new Error('El permiso solo puede leer public/img/* desde una distribución concreta.');
}

function merge(policy, statement) {
  const others = [policy.Statement ?? []].flat().filter((s) => s.Sid !== SID);
  if (statement) assertSafe(statement);
  return { ...policy, Version: policy.Version ?? '2012-10-17', Statement: statement ? [...others, statement] : others };
}

module.exports = { merge, SID };

if (require.main === module) {
  const [action, current, statement] = process.argv.slice(2);
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8') || '{}');
  if (action === 'add' && current && statement) console.log(JSON.stringify(merge(read(current), read(statement)), null, 2));
  else if (action === 'remove' && current) console.log(JSON.stringify(merge(read(current)), null, 2));
  else { console.error('Uso: merge-bucket-policy.cjs add <actual> <permiso> | remove <actual>'); process.exit(2); }
}
