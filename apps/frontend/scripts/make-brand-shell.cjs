#!/usr/bin/env node
// SEO-TECH-04 (resto): genera la copia de la shell con la marca de Vendix. La shell compartida
// (src/index.html) es neutra porque la reciben todas las tiendas; esta copia solo la usa
// deploy-s3.yml como RESPALDO de la portada y de las páginas comerciales prerenderizadas
// cuando falla el build comercial, para que vendix.online nunca se comparta como «Tienda en línea».
// Es el mismo index.html del build con dos diferencias: el título y el bloque de metas de marca
// (descripción, Open Graph y Twitter), insertado justo después de la meta robots.
//
// Uso: node scripts/make-brand-shell.cjs [entrada] [salida]
//   por defecto dist/vendix/browser/index.html → dist/brand-shell/index.html
// Sale con error (y no escribe nada) si la shell no es neutra o no tiene exactamente una meta robots.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const TITLE = 'Vendix — Plataforma de gestión y e-commerce para tu negocio';
const BRAND_META = [
  '<meta name="description" content="Crea tu tienda online, gestiona inventario, punto de venta, envíos y clientes desde un solo lugar. Potenciado con inteligencia artificial." />',
  '<meta property="og:type" content="website" />',
  '<meta property="og:title" content="Vendix — Tu negocio, simplificado" />',
  '<meta property="og:description" content="Plataforma todo-en-uno para gestionar tu negocio: e-commerce, inventario, POS, envíos y más. Potenciado con IA." />',
  '<meta property="og:image" content="https://vendix.online/og-image.png" />',
  '<meta property="og:image:width" content="1200" />',
  '<meta property="og:image:height" content="630" />',
  '<meta property="og:image:alt" content="Vendix — Tu negocio, simplificado" />',
  '<meta property="og:site_name" content="Vendix" />',
  '<meta property="og:locale" content="es_CO" />',
  '<meta name="twitter:card" content="summary_large_image" />',
  '<meta name="twitter:title" content="Vendix — Tu negocio, simplificado" />',
  '<meta name="twitter:image" content="https://vendix.online/og-image.png" />',
].join('\n    ');

const ROBOTS_RE = /<meta\s+name=["']robots["']\s+content=["']([^"']*)["']\s*\/?>/gi;
const TITLE_RE = /<title>[^<]*<\/title>/gi;

function makeBrandShell(html) {
  const robots = [...html.matchAll(ROBOTS_RE)];
  if (robots.length !== 1) throw new Error('Se esperaba una meta robots en la shell y hay ' + robots.length + '.');
  if (/noindex/i.test(robots[0][1])) throw new Error('La copia de marca es para páginas indexables: la shell de entrada es noindex.');
  if ((html.match(TITLE_RE) || []).length !== 1) throw new Error('Se esperaba un <title> en la shell.');
  if (/<meta[^>]+(property=["']og:|name=["']twitter:|name=["']description["'])/i.test(html))
    throw new Error('La shell compartida ya trae descripción, Open Graph o Twitter: debe ser neutra (SEO-TECH-04).');
  if (/<link[^>]+rel=["']canonical["']/i.test(html)) throw new Error('La shell no debe declarar canonical.');
  return html
    .replace(TITLE_RE, '<title>' + TITLE + '</title>')
    .replace(ROBOTS_RE, (m) => m + '\n    ' + BRAND_META);
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const input = path.resolve(root, process.argv[2] || 'dist/vendix/browser/index.html');
  const output = path.resolve(root, process.argv[3] || 'dist/brand-shell/index.html');
  const html = makeBrandShell(fs.readFileSync(input, 'utf8'));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, html);
  console.log('Shell de marca generada: ' + path.relative(root, output));
}

module.exports = { makeBrandShell, TITLE };
