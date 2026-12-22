#!/usr/bin/env node
// QUI-1332 — conserva en S3 los archivos con hash de las versiones anteriores del frontend y borra
// solo los que ya nadie puede estar usando.
//
//   node scripts/s3-releases.cjs record  <bucket> <dist>             antes de publicar los HTML
//   node scripts/s3-releases.cjs cleanup <bucket> <dist> [--dry-run]  al final; si falla, no afecta
//
// `record` guarda en _releases/<fecha>.json qué archivos con hash trae este deploy. Con esa historia
// se sabe cuándo dejó de estar publicada cada versión: la fecha del archivo en S3 no alcanza, porque
// una versión que estuvo 20 días en producción tiene archivos de hace 20 días y gente usándola hoy.
//
// Un archivo se borra solo si cumple TODO:
//   - su nombre es de los que genera el build con hash (raíz o media/). marketing/, noindex/,
//     _releases/, imágenes, íconos y cualquier archivo sin hash nunca entran;
//   - no está en el build actual ni en ninguna versión publicada en los últimos 14 días;
//   - se subió hace más de 14 días.
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HASHED_ASSET_RE, listHashedAssets } = require('./app-version.cjs');

const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const RELEASES_PREFIX = '_releases/';
const RELEASE_KEY_RE = /^_releases\/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})\.json$/;

const releaseKey = (now) => `${RELEASES_PREFIX}${new Date(now).toISOString().slice(0, 19).replace(/:/g, '-')}.json`;

function releaseTime(key) {
  const match = RELEASE_KEY_RE.exec(key);
  return match ? Date.parse(match[1].replace(/T(\d{2})-(\d{2})-(\d{2})$/, 'T$1:$2:$3Z')) : NaN;
}

/** Versiones que estuvieron publicadas en algún momento de los últimos 14 días. */
function recentReleaseKeys(keys, now) {
  const releases = keys.filter((key) => RELEASE_KEY_RE.test(key)).sort();
  // Una versión deja de estar publicada cuando sale la siguiente.
  return releases.filter((_, i) => i === releases.length - 1 || releaseTime(releases[i + 1]) > now - RETENTION_MS);
}

/** Qué se puede borrar. `releases` = listas de archivos de `recentReleaseKeys`. */
function planCleanup({ objects, currentFiles, releases, now }) {
  if (!currentFiles.length) throw new Error('El build actual no tiene archivos con hash: no se borra nada.');
  const keep = new Set([...currentFiles, ...releases.flat()]);
  return objects
    .filter(({ Key, LastModified }) => {
      const uploadedAt = Date.parse(LastModified);
      return HASHED_ASSET_RE.test(Key) && !keep.has(Key) && Number.isFinite(uploadedAt) && now - uploadedAt > RETENTION_MS;
    })
    .map(({ Key }) => Key);
}

function buildFiles(dist) {
  const dirs = ['vendix/browser', 'marketing-preview/browser'].map((dir) => path.join(dist, dir)).filter((dir) => fs.existsSync(dir));
  return [...new Set(dirs.flatMap(listHashedAssets))].sort();
}

const aws = (...args) => execFileSync('aws', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

function listObjects(bucket) {
  return JSON.parse(aws('s3api', 'list-objects-v2', '--bucket', bucket, '--query', 'Contents[].{Key:Key,LastModified:LastModified}', '--output', 'json') || 'null') || [];
}

function record(bucket, dist, now) {
  const files = buildFiles(dist);
  if (!files.length) throw new Error(`No hay archivos con hash en ${dist}`);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vendix-release-')), 'release.json');
  fs.writeFileSync(tmp, JSON.stringify({ files }));
  const key = releaseKey(now);
  aws('s3', 'cp', tmp, `s3://${bucket}/${key}`, '--cache-control', 'no-store', '--content-type', 'application/json');
  console.log(`Versión anotada en ${key} (${files.length} archivos con hash).`);
}

function cleanup(bucket, dist, now, dryRun) {
  const currentFiles = buildFiles(dist);
  const objects = listObjects(bucket);
  const releases = recentReleaseKeys(objects.map((o) => o.Key), now).map((key) => {
    const { files } = JSON.parse(aws('s3', 'cp', `s3://${bucket}/${key}`, '-'));
    if (!Array.isArray(files) || !files.length) throw new Error(`${key} no tiene la lista de archivos: no se borra nada.`);
    return files;
  });
  // Sin historia no se sabe qué versión estaba publicada: mejor no borrar.
  if (!releases.length) throw new Error('No hay versiones anotadas en _releases/: no se borra nada.');
  const doomed = planCleanup({ objects, currentFiles, releases, now });
  console.log(`${objects.length} objetos, ${releases.length} versiones de los últimos 14 días, ${doomed.length} archivos por borrar${dryRun ? ' (simulación)' : ''}.`);
  for (const key of doomed) console.log(`  ${key}`);
  if (dryRun) return;
  for (let i = 0; i < doomed.length; i += 500) {
    const batch = { Objects: doomed.slice(i, i + 500).map((Key) => ({ Key })), Quiet: true };
    const out = aws('s3api', 'delete-objects', '--bucket', bucket, '--delete', JSON.stringify(batch), '--output', 'json');
    if (out.trim() && JSON.parse(out).Errors?.length) throw new Error(`S3 no pudo borrar algunos archivos: ${out}`);
  }
}

if (require.main === module) {
  const [command, bucket, dist, flag] = process.argv.slice(2);
  if (!bucket || !dist || !['record', 'cleanup'].includes(command)) {
    console.error('Uso: s3-releases.cjs record|cleanup <bucket> <dist> [--dry-run]');
    process.exit(2);
  }
  if (command === 'record') record(bucket, path.resolve(dist), Date.now());
  else cleanup(bucket, path.resolve(dist), Date.now(), flag === '--dry-run');
}

module.exports = { RETENTION_MS, releaseKey, releaseTime, recentReleaseKeys, planCleanup, buildFiles };
