/**
 * QUI-1492 · HTTPS de la prueba: `api.vendix.com` va al servidor de la API y los demás
 * dominios de Vendix reciben la aplicación compilada. Cualquier otro dominio: 404.
 * Uso: node proxy.cjs <carpeta de la aplicación> <llave> <certificado>
 */
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const [dir, key, cert] = process.argv.slice(2);
const root = path.resolve(dir);
const index = ['index.html', 'index.csr.html'].map((name) => path.join(root, name)).find((file) => fs.existsSync(file));
if (!index) throw new Error(`No hay página de inicio en ${root}`);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
};

https
  .createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const host = (req.headers.host ?? '').split(':')[0];
    if (host === 'api.vendix.com') {
      const upstream = http.request(
        { host: '127.0.0.1', port: 3000, method: req.method, path: req.url, headers: req.headers },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
      return;
    }
    if (host !== 'vendix.com' && !host.endsWith('.vendix.com')) return void res.writeHead(404).end();
    const asked = path.join(root, path.normalize(decodeURIComponent(req.url.split('?')[0])));
    const found = asked.startsWith(root + path.sep) && fs.existsSync(asked) && fs.statSync(asked).isFile();
    if (!found && path.extname(asked)) return void res.writeHead(404).end();
    const file = found ? asked : index;
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  })
  .listen(8443, '127.0.0.1', () => console.log('HTTPS de la prueba en 8443'));
