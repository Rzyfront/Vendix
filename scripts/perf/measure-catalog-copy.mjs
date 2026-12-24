#!/usr/bin/env node
// Mide la copia del catálogo: consultas a la base y tiempo del servidor, con y sin copia.
// Crea su propio Postgres en Docker y lo borra al terminar. No lee DATABASE_URL ni los `.env`:
// no puede tocar otra base. Uso: scripts/perf/README.md.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const { values: opt } = parseArgs({ options: {
  products: { type: 'string', default: '153' }, runs: { type: 'string', default: '40' }, out: { type: 'string' },
} });
const count = (name, min) => {
  const value = Number(opt[name]);
  if (!Number.isInteger(value) || value < min) throw new Error(`--${name} debe ser un entero desde ${min}`);
  return String(value);
};
const settings = { PRODUCTS: count('products', 1), RUNS: count('runs', 1) };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const BACKEND = path.join(ROOT, 'apps/backend');
const IMAGE = 'pgvector/pgvector:0.8.2-pg15'; // la misma del CI
const box = `vendix-perf-${randomBytes(4).toString('hex')}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vendix-perf-catalog-'));

// Solo lo indispensable del entorno: ninguna conexión ni clave heredada.
const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
const docker = (args, options = {}) => execFileSync('docker', args, { encoding: 'utf8', ...options });
const sql = (text) => docker(['exec', '-i', box, 'psql', '-U', 'vendix', '-d', 'vendix_test', '-v', 'ON_ERROR_STOP=1', '-q'],
  { input: text, stdio: ['pipe', 'ignore', 'inherit'] });
const prisma = (args) => execFileSync(process.execPath, [path.join(ROOT, 'node_modules/prisma/build/index.js'), ...args],
  { cwd: work, env, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] });

const clean = () => {
  spawnSync('docker', ['rm', '-f', '-v', box], { stdio: 'ignore' });
  fs.rmSync(work, { recursive: true, force: true });
};
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { clean(); process.exit(1); });

try {
  // Cliente propio: el instalado puede ser de otra rama.
  const schema = path.join(work, 'schema.prisma');
  const source = fs.readFileSync(path.join(BACKEND, 'prisma/schema.prisma'), 'utf8');
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(work, 'node_modules'));
  fs.writeFileSync(schema, source.replace(/(generator client \{)/, '$1\n  output = "./client"'));
  // Sin configuración, `migrate diff` termina bien pero no escribe nada. No se conecta a esta dirección.
  fs.writeFileSync(path.join(work, 'prisma.config.mjs'), "export default { datasource: { url: 'postgresql://sin-uso@127.0.0.1:1/sin-uso' } };\n");
  prisma(['generate', '--schema', schema]);
  const tables = prisma(['migrate', 'diff', '--from-empty', '--to-schema', schema, '--script']);
  if (!tables.includes('CREATE TABLE "products"')) throw new Error('Prisma no entregó el esquema');

  docker(['run', '-d', '--rm', '--name', box, '-p', '127.0.0.1::5432', '-e', 'POSTGRES_USER=vendix',
    '-e', 'POSTGRES_PASSWORD=vendix', '-e', 'POSTGRES_DB=vendix_test', IMAGE], { stdio: ['ignore', 'ignore', 'inherit'] });
  // Por TCP: al crear la base, la imagen arranca antes un servidor que solo oye en su socket.
  const ready = () => spawnSync('docker', ['exec', box, 'pg_isready', '-h', '127.0.0.1', '-U', 'vendix', '-d', 'vendix_test']).status === 0;
  for (let i = 0; !ready(); i += 1) {
    if (i === 60) throw new Error('Postgres no arrancó');
    await new Promise((ok) => setTimeout(ok, 500));
  }
  const port = docker(['port', box, '5432/tcp']).trim().split(':').pop();
  sql('CREATE EXTENSION IF NOT EXISTS vector;');
  sql(tables);
  const migration = fs.readFileSync(path.join(BACKEND, 'prisma/migrations/20270429090000_catalog_copy_versions/migration.sql'), 'utf8');
  sql(`BEGIN;\n${migration}\nCOMMIT;`);

  const bundle = path.join(work, 'measure.cjs');
  await build({
    entryPoints: [path.join(HERE, 'catalog-copy-lab.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs',
    packages: 'external', tsconfig: path.join(BACKEND, 'tsconfig.json'), logLevel: 'error',
    alias: { '@prisma/client': path.join(work, 'client/index.js') }, external: [path.join(work, 'client/index.js')],
  });
  const out = path.join(work, 'result.json');
  execFileSync(process.execPath, [bundle], { cwd: work, stdio: 'inherit', env: { ...env, ...settings, OUT: out,
    NODE_PATH: [path.join(ROOT, 'node_modules'), path.join(BACKEND, 'node_modules')].join(path.delimiter),
    DATABASE_URL: `postgresql://vendix:vendix@127.0.0.1:${port}/vendix_test?schema=public` } });

  const rows = JSON.parse(fs.readFileSync(out, 'utf8'));
  console.table(rows);
  if (opt.out) fs.writeFileSync(opt.out, `${JSON.stringify({ date: new Date().toISOString(), products: +settings.PRODUCTS, runs: +settings.RUNS, rows }, null, 2)}\n`);
} finally {
  clean();
}
