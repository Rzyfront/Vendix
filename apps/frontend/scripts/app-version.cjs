#!/usr/bin/env node
// QUI-1332 — identificador de la versión publicada del frontend.
//
// Sale del CONTENIDO del bundle (nombre + bytes de cada JS/CSS con hash), nunca del commit, la
// fecha ni el número de build: un deploy de solo backend, de documentos o del mismo código da el
// MISMO identificador y nadie recibe un aviso falso de «Nueva actualización disponible».
//
// Uso (después de `npm run build:prod` y, si se pudo, `build:marketing-preview`):
//   node scripts/app-version.cjs [dist]     por defecto apps/frontend/dist
//     1. escribe <meta name="vendix-app-version"> en dist/vendix/browser/index.html: con ella la
//        app abierta sabe qué versión es (la shell noindex se copia después de esta y la hereda);
//     2. escribe dist/app-version/app-version.json, que deploy-s3.yml publica AL FINAL de todo.
//   El HTML comercial (dist/marketing-preview) es otro build: solo se marca si su bundle es
//   idéntico al de la app; si no, se queda sin versión y ahí nunca se compara ni se avisa.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Archivos que genera el build con hash de contenido: raíz (chunk-, main-, styles-) y media/. */
const HASHED_ASSET_RE = /^(?:[^/]+-[A-Z0-9]{8}\.(?:js|css)(?:\.map)?|media\/[^/]+-[A-Z0-9]{8}\.[a-z0-9]+)$/;
const BUNDLE_RE = /^[^/]+-[A-Z0-9]{8}\.(?:js|css)$/;
const META_RE = /\s*<meta name="vendix-app-version" content="[^"]*"\s*\/?>/g;

function listFiles(dir, prefix = '') {
  return fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(dir, rel) : [rel];
  });
}

const listHashedAssets = (browserDir) => listFiles(browserDir).filter((file) => HASHED_ASSET_RE.test(file)).sort();

function computeVersion(browserDir) {
  const files = listFiles(browserDir).filter((file) => BUNDLE_RE.test(file)).sort();
  if (!files.some((file) => file.startsWith('main-'))) throw new Error(`No hay main-*.js en ${browserDir}`);
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const content = crypto.createHash('sha256').update(fs.readFileSync(path.join(browserDir, file))).digest('hex');
    hash.update(`${file}:${content}\n`);
  }
  return hash.digest('hex').slice(0, 32);
}

function stampHtml(html, version) {
  const clean = html.replace(META_RE, '');
  // `<head>`, no `<header>`: las páginas comerciales prerenderizadas traen los dos.
  const head = /<head(?:\s[^>]*)?>/i;
  if (!head.test(clean)) throw new Error('El HTML no tiene <head>.');
  return clean.replace(head, (tag) => `${tag}<meta name="vendix-app-version" content="${version}">`);
}

function stampFile(file, version) {
  fs.writeFileSync(file, stampHtml(fs.readFileSync(file, 'utf8'), version));
}

function stampDist(dist) {
  const appDir = path.join(dist, 'vendix/browser');
  const version = computeVersion(appDir);
  stampFile(path.join(appDir, 'index.html'), version);

  const marketingDir = path.join(dist, 'marketing-preview/browser');
  let marketing = 'sin build comercial';
  if (fs.existsSync(path.join(marketingDir, 'index.html'))) {
    const same = computeVersion(marketingDir) === version;
    if (same) {
      for (const file of listFiles(marketingDir)) if (/(^|\/)index\.html$/.test(file)) stampFile(path.join(marketingDir, file), version);
    }
    marketing = same ? 'mismo bundle que la app (marcado)' : 'bundle distinto (sin versión)';
  }

  const out = path.join(dist, 'app-version/app-version.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ app: 'vendix-web', version }) + '\n');
  return { version, marketing, out };
}

if (require.main === module) {
  const dist = path.resolve(process.argv[2] || path.join(__dirname, '../dist'));
  const { version, marketing } = stampDist(dist);
  console.log(`Versión del frontend: ${version}`);
  console.log(`Build comercial: ${marketing}`);
}

module.exports = { HASHED_ASSET_RE, listHashedAssets, computeVersion, stampHtml, stampDist };
