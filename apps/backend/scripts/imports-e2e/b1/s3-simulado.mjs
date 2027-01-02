/**
 * S3 simulado para la aceptación de B1 (u6-qa1). Proceso aparte: guarda los
 * objetos en disco, así su memoria no se mezcla con la del backend medido.
 *
 *   node s3-simulado.mjs <carpeta-vacía>     → imprime {"port": N} al estar listo
 *   node s3-simulado.mjs <carpeta> --conservar  → sigue con los objetos que dejó otra corrida
 *
 * Habla el protocolo REST que usa el SDK de AWS con el `S3Service` real:
 * PUT, PUT copia, GET (con Range y versionId), HEAD, DELETE, DeleteObjects,
 * ListObjectsV2 y ListObjectVersions, en un bucket con versiones.
 *
 * Un PUT prefirmado se rechaza si no trae las cabeceras que la firma cubre.
 * La firma en sí NO se comprueba: eso solo lo prueba el bucket real.
 *
 * `POST /__control` cambia su comportamiento: `head_missing` (404 o 403),
 * `fail_copy` (la copia responde 500) y `latency_ms`.
 * `GET /__control` devuelve cuántas operaciones recibió de cada tipo.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { copyFile, stat, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

const root = process.argv[2];
if (!root) throw new Error('Falta la carpeta de trabajo');

/** clave → versiones, la última al final. */
const store = new Map();
const indice = process.argv[3] === '--conservar' ? join(root, 'indice.json') : null;
if (indice && existsSync(indice)) {
  for (const [key, versions] of JSON.parse(readFileSync(indice, 'utf8'))) store.set(key, versions.map((v) => ({ ...v, at: new Date(v.at) })));
}
const guardar = () => {
  if (!indice) return;
  writeFileSync(`${indice}.nuevo`, JSON.stringify([...store]));
  renameSync(`${indice}.nuevo`, indice);
};
const control = { head_missing: 404, fail_copy: false, latency_ms: 0 };
const calls = {};
const count = (name) => (calls[name] = (calls[name] ?? 0) + 1);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const xml = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/xml' });
  res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
};
const fail = (res, status, code, head = false) => {
  if (head) return res.writeHead(status).end();
  return xml(res, status, `<Error><Code>${code}</Code><Message>${code}</Message><RequestId>sim</RequestId></Error>`);
};
const readBody = async (req) => {
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  return Buffer.concat(parts);
};
const versionsOf = (key) => store.get(key) ?? [];
const latest = (key) => {
  const last = versionsOf(key).at(-1);
  return last && !last.marker ? last : null;
};
const find = (key, versionId) => (versionId ? versionsOf(key).find((v) => v.id === versionId && !v.marker) : latest(key)) ?? null;

/** Quita el envoltorio `aws-chunked` con que el SDK manda los flujos. */
function dechunk() {
  let pending = Buffer.alloc(0);
  let left = 0;
  let done = false;
  return new Transform({
    transform(chunk, _enc, next) {
      pending = Buffer.concat([pending, chunk]);
      while (!done) {
        if (left > 0) {
          const take = pending.subarray(0, left);
          if (!take.length) break;
          this.push(take);
          left -= take.length;
          pending = pending.subarray(take.length);
          if (left > 0) break;
          left = -2; // sigue el \r\n del trozo
        }
        if (left === -2) {
          if (pending.length < 2) break;
          pending = pending.subarray(2);
          left = 0;
        }
        const end = pending.indexOf('\r\n');
        if (end < 0) break;
        const size = parseInt(pending.subarray(0, end).toString('latin1').split(';')[0], 16);
        pending = pending.subarray(end + 2);
        if (size === 0) done = true;
        else left = size;
      }
      next();
    },
  });
}

async function put(req, res, key, query) {
  const h = req.headers;
  if (h['x-amz-copy-source']) {
    count('copy');
    if (control.fail_copy) return fail(res, 500, 'InternalError');
    const from = decodeURIComponent(h['x-amz-copy-source']).replace(/^\//, '').split('/').slice(1).join('/');
    const source = latest(from.split('?versionId=')[0]);
    if (!source) return fail(res, 404, 'NoSuchKey');
    const id = randomUUID();
    await copyFile(source.file, join(root, id));
    push(key, { ...source, id, file: join(root, id), sse: h['x-amz-server-side-encryption'] ?? source.sse, at: new Date() });
    res.setHeader('x-amz-version-id', id);
    return xml(res, 200, `<CopyObjectResult><LastModified>${new Date().toISOString()}</LastModified><ETag>"${source.etag}"</ETag></CopyObjectResult>`);
  }
  const signed = query.get('X-Amz-SignedHeaders');
  if (signed) {
    count('put_presigned');
    const missing = signed.split(';').filter((name) => !h[name]);
    if (missing.length > 0 || !signed.includes('x-amz-server-side-encryption') || !signed.includes('content-length')) {
      req.resume();
      return fail(res, 403, 'SignatureDoesNotMatch');
    }
  } else count('put');
  const id = randomUUID();
  const file = join(root, id);
  const md5 = createHash('md5');
  const steps = [req];
  if (String(h['content-encoding'] ?? '').includes('aws-chunked')) steps.push(dechunk());
  steps.push(new Transform({ transform(c, _e, n) { md5.update(c); n(null, c); } }), createWriteStream(file));
  await pipeline(...steps);
  const etag = md5.digest('hex');
  push(key, { id, file, etag, size: (await stat(file)).size, type: h['content-type'] ?? 'binary/octet-stream', sse: h['x-amz-server-side-encryption'] ?? null, at: new Date() });
  res.writeHead(200, { etag: `"${etag}"`, 'x-amz-version-id': id }).end();
}

function push(key, version) {
  store.set(key, [...versionsOf(key), version]);
  guardar();
}

async function remove(key, versionId) {
  if (!versionId) {
    if (store.has(key)) push(key, { id: randomUUID(), marker: true, at: new Date() });
    return;
  }
  const gone = versionsOf(key).find((v) => v.id === versionId);
  const left = versionsOf(key).filter((v) => v.id !== versionId);
  if (left.length) store.set(key, left);
  else store.delete(key);
  guardar();
  if (gone?.file) await unlink(gone.file).catch(() => undefined);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://s3');
    if (url.pathname === '/__control') {
      if (req.method === 'POST') Object.assign(control, JSON.parse((await readBody(req)).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ control, calls, keys: [...store.keys()].filter((k) => latest(k)) }));
    }
    if (control.latency_ms) await new Promise((r) => setTimeout(r, control.latency_ms));
    const [bucket, ...rest] = url.pathname.slice(1).split('/').map(decodeURIComponent);
    const key = rest.join('/');
    const query = url.searchParams;
    if (!key) {
      const prefix = query.get('prefix') ?? '';
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      if (req.method === 'POST' && query.has('delete')) {
        count('delete_many');
        const wanted = [...(await readBody(req)).toString('utf8').matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]);
        for (const k of wanted) await remove(k, null);
        return xml(res, 200, `<DeleteResult>${wanted.map((k) => `<Deleted><Key>${esc(k)}</Key></Deleted>`).join('')}</DeleteResult>`);
      }
      if (query.has('versions')) {
        count('list_versions');
        const entries = keys.flatMap((k) =>
          versionsOf(k).map((v, i, all) => {
            const tag = v.marker ? 'DeleteMarker' : 'Version';
            return `<${tag}><Key>${esc(k)}</Key><VersionId>${v.id}</VersionId><IsLatest>${i === all.length - 1}</IsLatest><LastModified>${v.at.toISOString()}</LastModified></${tag}>`;
          }),
        );
        return xml(res, 200, `<ListVersionsResult><Name>${bucket}</Name><IsTruncated>false</IsTruncated>${entries.join('')}</ListVersionsResult>`);
      }
      count('list');
      const live = keys.filter((k) => latest(k));
      return xml(res, 200, `<ListBucketResult><Name>${bucket}</Name><KeyCount>${live.length}</KeyCount><IsTruncated>false</IsTruncated>${live
        .map((k) => `<Contents><Key>${esc(k)}</Key><LastModified>${latest(k).at.toISOString()}</LastModified><Size>${latest(k).size}</Size></Contents>`)
        .join('')}</ListBucketResult>`);
    }
    if (req.method === 'PUT') return await put(req, res, key, query);
    if (req.method === 'DELETE') {
      count('delete');
      await remove(key, query.get('versionId'));
      return res.writeHead(204).end();
    }
    const head = req.method === 'HEAD';
    count(head ? 'head' : 'get');
    const found = find(key, query.get('versionId'));
    if (!found) return head ? fail(res, control.head_missing, 'NotFound', true) : fail(res, 404, 'NoSuchKey');
    const headers = {
      'content-type': found.type,
      'content-length': found.size,
      etag: `"${found.etag}"`,
      'last-modified': found.at.toUTCString(),
      'x-amz-version-id': found.id,
      ...(found.sse ? { 'x-amz-server-side-encryption': found.sse } : {}),
    };
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && !head) {
      const start = Number(range[1]);
      const end = Math.min(range[2] ? Number(range[2]) : found.size - 1, found.size - 1);
      res.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${found.size}` });
      return void createReadStream(found.file, { start, end }).pipe(res);
    }
    res.writeHead(200, headers);
    return head ? void res.end() : void createReadStream(found.file).pipe(res);
  } catch (error) {
    if (!res.headersSent) fail(res, 500, 'InternalError');
    process.stderr.write(`${error?.stack ?? error}\n`);
  }
});

server.listen(0, '127.0.0.1', () => process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`));
// Muere con quien lo lanzó.
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
