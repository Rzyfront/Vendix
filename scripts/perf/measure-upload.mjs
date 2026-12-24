#!/usr/bin/env node
// Mide cuánto pesa una foto al subirla: antes (JPEG 0,9 en base64 dentro del guardado) y ahora
// (`compress-image.ts`, el mismo código de la app). Uso: scripts/perf/README.md.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { launch, median } from './chrome.mjs';

const { values: opt, positionals } = parseArgs({ allowPositionals: true, options: {
  use: { type: 'string', default: 'photo' }, runs: { type: 'string', default: '5' }, out: { type: 'string' },
} });
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CARRUSEL = path.join(ROOT, 'apps/frontend/src/assets/images/carrusel');
const files = positionals.length
  ? positionals
  : fs.readdirSync(CARRUSEL).filter((name) => /\.(jpe?g|png|webp)$/i.test(name)).map((name) => path.join(CARRUSEL, name));

const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.heic': 'image/heic', '.heif': 'image/heif' };

const { outputFiles } = await build({
  stdin: {
    resolveDir: path.join(ROOT, 'apps/frontend/src/app/shared/utils'),
    contents: `
      import { compressImage } from './compress-image';
      import { decodeImage } from './decode-image';
      window.measure = async (index, name, type, use, runs) => {
        const blob = await (await fetch('/' + index)).blob();
        const file = new File([blob], name, { type });
        const { source, width, height, release } = await decodeImage(file);
        // Antes: el recorte salía a su tamaño, hasta 4096 px, y viajaba en base64.
        const scale = Math.min(1, 4096 / Math.max(width, height));
        const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(width * scale), height: Math.round(height * scale) });
        canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
        release();
        const before = canvas.toDataURL('image/jpeg', 0.9).length;
        const times = [];
        let light;
        for (let i = 0; i < runs; i += 1) {
          const start = performance.now();
          light = await compressImage(file, use);
          times.push(performance.now() - start);
        }
        return JSON.stringify({ width, height, original: file.size, before, now: light.size, type: light.type, times });
      };`,
  },
  bundle: true, write: false, format: 'iife', logLevel: 'error', nodePaths: [path.join(ROOT, 'node_modules')],
});

const server = http.createServer((request, response) => {
  if (request.url === '/') response.setHeader('Content-Type', 'text/html').end('<script src="/app.js"></script>');
  else if (request.url === '/app.js') response.setHeader('Content-Type', 'text/javascript').end(outputFiles[0].text);
  else if (files[request.url.slice(1)]) response.end(fs.readFileSync(files[request.url.slice(1)]));
  else response.writeHead(404).end();
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));

const browser = await launch();
const rows = {};
try {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const loaded = new Promise((ok) => browser.listeners.set(sessionId, (method) => method === 'Page.loadEventFired' && ok()));
  await browser.send('Page.enable', {}, sessionId);
  await browser.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` }, sessionId);
  await loaded;
  for (const [index, file] of files.entries()) {
    const name = path.basename(file);
    const args = [index, name, TYPES[path.extname(file).toLowerCase()] ?? '', opt.use, Number(opt.runs)];
    const { result, exceptionDetails } = await browser.send('Runtime.evaluate',
      { awaitPromise: true, expression: `measure(...${JSON.stringify(args)})` }, sessionId);
    if (exceptionDetails) throw new Error(`${name}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    const r = JSON.parse(result.value);
    rows[name] = { medidas: `${r.width}x${r.height}`, original_kB: Math.round(r.original / 1000), antes_kB: Math.round(r.before / 1000),
      ahora_kB: Math.round(r.now / 1000), formato: r.type, reducir_s: +(median(r.times) / 1000).toFixed(2) };
  }
} finally {
  await browser.close();
  server.close();
}
console.table(rows);
if (opt.out) fs.writeFileSync(opt.out, `${JSON.stringify({ date: new Date().toISOString(), use: opt.use, runs: Number(opt.runs), files: rows }, null, 2)}\n`);
