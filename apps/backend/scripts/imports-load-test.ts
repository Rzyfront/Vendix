/* eslint-disable @typescript-eslint/no-explicit-any */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { QueueEvents, type Queue } from 'bullmq';
import * as ExcelJS from 'exceljs';
import { RequestContextService } from 'src/common/context/request-context.service';
import { AiScanJobService } from 'src/common/ai-scan-jobs/ai-scan-job.service';
import { S3Service } from 'src/common/services/s3.service';
import { anotarEvidencia, CLAVE, espera, levantar, type EntornoB1 } from './imports-e2e/b1/entorno';
import { Base, crearTienda, Importacion, type Archivo, type Tienda } from './imports-e2e/b1/tienda';

/**
 * u5-15 · medición del importador con 10.000 y 50.000 filas (ODD §12, S15).
 *
 * La API corre en este proceso (rol `api`, el `main.ts` real) y el WORKER en un
 * contenedor `node:20-alpine` con los límites de producción
 * (`deploy-backend-ec2.yml`: 2560m, 3072m con swap, heap de 2048 MB). La memoria
 * que se informa es la de ese contenedor.
 *
 * Cómo correrlo, con sus variables: `scripts/imports-e2e/b1/README.md`,
 * «Medición de carga». Siempre con heavy-lock.
 *
 * La compuerta (`IMPORT_ENABLED_SCOPE`, `IMPORT_DEFERRED_KINDS`) se abre SOLO en
 * la memoria de estos dos procesos. El modelo de IA es simulado: no sale nada
 * a internet (el contenedor no resuelve nombres externos).
 */
const BACKEND = path.resolve(__dirname, '..');
const real = (ruta: string): string => (fs.mkdirSync(ruta, { recursive: true }), fs.realpathSync(ruta));
// Bajo $HOME: la máquina virtual de Docker no siempre comparte `/tmp`.
const DIR = real(process.env.U515_DIR ?? path.join(process.env.HOME!, '.openclaw/tmp/u515'));
const CLIENTE = path.join(DIR, 'cliente');
const PG = process.env.B1_PG ?? 'b1_aceptacion_pg';
const REDIS = process.env.B1_REDIS ?? 'b1_aceptacion_redis';
const RED = 'u515_net';
const WORKER = 'u515_worker';
const ESCALA = Number(process.env.U515_ESCALA ?? 1);
const FASES = (process.env.U515_FASES ?? '').split(',').filter(Boolean);
const MIB = 1024 * 1024;
const TOPE_MIB = 2_253; // 2,2 GiB
const HEAP_MB = Number(process.env.U515_HEAP ?? 2048);
const HORA = 3_600_000;
/**
 * Deja un archivo donde el contenedor lo lee. El nombre lleva la huella: la
 * carpeta compartida de Docker en macOS sirve un rato el contenido anterior.
 */
const publicar = (nombre: string, contenido: string | Buffer): string => {
  const final = `${createHash('sha1').update(contenido).digest('hex').slice(0, 12)}-${nombre}`;
  fs.writeFileSync(path.join(DIR, final), contenido);
  return final;
};
const n = (filas: number): number => Math.max(20, Math.round(filas * ESCALA));
const seg = (ms: number): number => Math.round(ms / 100) / 10;
/** Con `U515_PERFIL=<carpeta>`, en qué se va el tiempo de la API durante `trabajo` (se abre en Chrome DevTools). */
async function conPerfil<T>(nombre: string, trabajo: () => Promise<T>): Promise<T> {
  if (!process.env.U515_PERFIL) return trabajo();
  const { Session } = await import('inspector/promises');
  const sesion = new Session();
  sesion.connect();
  await sesion.post('Profiler.enable');
  await sesion.post('Profiler.start');
  try {
    return await trabajo();
  } finally {
    const { profile } = await sesion.post('Profiler.stop');
    sesion.disconnect();
    fs.writeFileSync(path.join(process.env.U515_PERFIL, `${Date.now()}-${nombre}.cpuprofile`), JSON.stringify(profile));
  }
}
const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * MIB }).trim();
/** `node_modules` de linux-musl, solo lectura: el volumen indicado o el que ya usa el backend local. */
const VOLUMEN = ((): string => {
  const plantilla = '{{range .Mounts}}{{if eq .Destination "/app/node_modules"}}{{.Name}}{{end}}{{end}}';
  try {
    return docker('volume', 'inspect', '-f', '{{.Name}}', process.env.U515_NODE_MODULES || docker('inspect', '-f', plantilla, 'vendix_backend'));
  } catch {
    throw new Error('Falta el volumen con node_modules de linux-musl: indica uno que exista en U515_NODE_MODULES (README de imports-e2e/b1, «Medición de carga»)');
  }
})();
const git = (...args: string[]): string => execFileSync('git', args, { cwd: BACKEND, encoding: 'utf8' }).trim();
/** Sobre qué código se midió; `U515_SRC` manda sobre el del árbol. */
const CODIGO = process.env.U515_SRC ? { src: process.env.U515_SRC } : { commit: git('rev-parse', '--short=10', 'HEAD'), src_con_cambios: git('status', '--porcelain', '--', 'src') !== '' };
/** Con qué límites se midió: dos corridas del mismo código no se comparan si cambian el heap, las cargas a la vez o la página. */
const CONFIGURACION = ((): Record<string, number | null> => {
  const de = (archivo: string, constante: string): number | null => {
    const texto = fs.readFileSync(path.join(process.env.U515_SRC ?? path.join(BACKEND, 'src'), 'domains/store/imports/apply', archivo), 'utf8');
    return Number(new RegExp(`const ${constante} = (\\d+)`).exec(texto)?.[1]) || null;
  };
  return { heap_worker_mb: HEAP_MB, cargas_a_la_vez: de('import-apply.types.ts', 'IMPORT_APPLY_QUEUE_CONCURRENCY'), filas_por_pagina_con_existencias: de('import-apply.runner.ts', 'STOCK_PAGE_ROWS') };
})();
/** Lo que `cadena` deja cargado, para `cadena-seguir` y `cadena-deshacer`; sus archivos quedan en `S3_CADENA`. */
const CADENA = path.join(DIR, `cadena${ESCALA < 1 ? '-ensayo' : ''}.json`);
const S3_CADENA = path.join(DIR, `s3-cadena${ESCALA < 1 ? '-ensayo' : ''}`);
let enMarcha: WorkerMedido | undefined;
/** Lo medido hasta ahora por la fase en curso: si el worker muere, se anota con la muerte. */
let aMedias: (() => Record<string, unknown>) | undefined;
/** Las fases que existen, para rechazar un nombre mal escrito en vez de no correr nada y salir en verde. */
const CONOCIDAS: string[] = [];
/** Miden solo el hilo lector, en contenedores sueltos. */
const SIN_WORKER = ['anchos', 'hilo-solo', 'partes'];
let murioEn = '';
/** Si el worker muere a mitad de una fase, lo anota con su última memoria y la fase falla ahí; las que siguen no corren. */
const fase = (id: string, fn: () => Promise<void>): void => {
  CONOCIDAS.push(id);
  if (!FASES.includes(id)) return;
  it(id, async () => {
    // Sin worker no hay muerte que vigilar.
    const worker = SIN_WORKER.includes(id) ? undefined : enMarcha;
    // Sin línea en la evidencia: esta fase no midió nada.
    if (worker && murioEn) throw new Error(`No corrió: el worker murió en la fase «${murioEn}»`);
    aMedias = undefined;
    await (worker ? Promise.race([fn(), worker.muerte]) : fn()).catch((error) => {
      if (worker && !worker.vive()) {
        murioEn = id;
        anotar('worker-muerto', { fase: id, motivo: String(error), ...aMedias?.(), ...worker.ultimos() });
      }
      throw error;
    });
  });
};
const anotar = (caso: string, datos: Record<string, unknown>): void => {
  anotarEvidencia(caso, { a_las: new Date().toISOString(), escala: ESCALA, ...CODIGO, ...CONFIGURACION, ...datos });
  const { cumple } = datos as { cumple?: boolean | { numeracion?: boolean } };
  console.log(`${cumple === false || (typeof cumple === 'object' && cumple.numeracion === false) ? '✕ NO CUMPLE EL OBJETIVO' : '·'} ${caso} ${JSON.stringify(datos).slice(0, 1_500)}`);
};

// ─── Los dos procesos medidos ───────────────────────────────────────────────

/**
 * Lo que se cambia en memoria, igual en la API y en el worker: la compuerta de
 * O5 y los destinos que aún no registra ningún módulo (facturas de compra,
 * segmentos y cartera de apertura). En el worker anota además cada transacción y cada lectura.
 */
const PRECARGA = `
const path = require('node:path');
const Module = require('node:module');
const { isMainThread } = require('node:worker_threads');
// Al medir un código anterior (U515_SRC) puede faltar el destino de compras: esa versión se mide sin él.
const siExiste = (cargar, p) => { try { return cargar(p); } catch (e) { if (process.env.U515_SRC && e.code === 'MODULE_NOT_FOUND') return null; throw e; } };
module.exports = function abrir(cargar, medir) {
  const I = 'src/domains/store/imports/';
  const { IMPORT_ENABLED_SCOPE } = cargar(I + 'contracts/import-decisions');
  const { IMPORT_DEFERRED_KINDS } = cargar(I + 'contracts/imports-contract');
  Object.assign(IMPORT_ENABLED_SCOPE, {
    formats: ['xlsx', 'xls', 'csv', 'tsv', 'txt', 'pdf', 'png', 'jpg'], max_rows: 50000,
    existing_choices: ['keep', 'update', 'replace', 'create_separate'], classifier: false, free_text: true, undo: true,
  });
  for (const k of Object.keys(IMPORT_DEFERRED_KINDS)) delete IMPORT_DEFERRED_KINDS[k];
  const { NestFactory } = cargar('@nestjs/core');
  const registrar = () => {
    const { ImportsModule } = cargar(I + 'imports.module');
    const sumar = (clave, ...valores) => Reflect.defineMetadata(clave, [...new Set([...Reflect.getMetadata(clave, ImportsModule), ...valores])], ImportsModule);
    sumar('imports', cargar('src/domains/store/customers/crm/customer-crm.module').CustomerCrmModule, cargar('src/domains/store/orders/purchase-orders/purchase-orders.module').PurchaseOrdersModule,
      cargar('src/domains/store/accounts-receivable/accounts-receivable.module').AccountsReceivableModule, cargar('src/domains/store/accounts-payable/accounts-payable.module').AccountsPayableModule);
    sumar('providers', cargar(I + 'adapters/crm-segments/crm-segments-import-targets.registrar').CrmSegmentsImportTargetsRegistrar, cargar(I + 'adapters/accounting/payables-opening.import-target').OpeningPortfolioImportTargetsRegistrar, ...Object.values(siExiste(cargar, I + 'adapters/purchases/purchases-import-targets.registrar') ?? {}).filter((x) => x.name === 'PurchasesImportTargetsRegistrar'));
  };
  for (const metodo of ['create', 'createApplicationContext']) {
    const original = NestFactory[metodo].bind(NestFactory);
    NestFactory[metodo] = async (...args) => {
      registrar();
      const app = await original(...args);
      if (medir) medir(app, cargar);
      return app;
    };
  }
};
if (process.env.U515_CONTENEDOR) {
  const RAIZ = '/app/dist/';
  const resolver = Module._resolveFilename;
  Module._resolveFilename = function (pedido, ...resto) {
    let p = pedido;
    if (p === '@prisma/client') p = '/cliente/index.js';
    else if (p.startsWith('src/')) p = RAIZ + p;
    else if (p.startsWith('@common/')) p = RAIZ + 'src/common/' + p.slice(8);
    return resolver.call(this, p, ...resto);
  };
  const real = globalThis.fetch;
  globalThis.fetch = (url, opciones) => {
    const destino = String(url?.url ?? url).replace('https://openrouter.ai', process.env.U515_MODELO);
    return real(destino, opciones);
  };
  if (isMainThread && !process.env.U515_SUELTO) {
    const linea = (o) => process.stdout.write('@@' + JSON.stringify(o) + '\\n');
    // Lo que queda tras cada limpieza completa es memoria en uso; el resto es basura que Node aún no recoge.
    const { PerformanceObserver, constants } = require('node:perf_hooks');
    const mib = (x) => Math.round(x / 1048576);
    const memoria = (t) => { const m = process.memoryUsage(); linea({ t, heap: mib(m.heapUsed), reservado: mib(m.heapTotal), fuera: mib(m.external), rss: mib(m.rss) }); };
    new PerformanceObserver((l) => { if (l.getEntries().some((x) => x.detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR)) memoria('limpieza'); }).observe({ entryTypes: ['gc'] });
    setInterval(() => memoria('memoria'), 1000).unref();
    // Cifrar la clave de cada cliente nuevo: se cronometra antes de que alguien copie la función al importarla.
    const bcrypt = require('bcrypt');
    const cifrar = bcrypt.hash;
    bcrypt.hash = async (...args) => { const inicio = performance.now(); try { return await cifrar(...args); } finally { linea({ t: 'paso', paso: 'cifrar_clave', ms: performance.now() - inicio }); } };
    module.exports((p) => require(p), (app, cargar) => {
      const I = 'src/domains/store/imports/';
      const tx = app.get(cargar(I + 'apply/import-apply.ports').ImportApplyTransactions, { strict: false });
      const run = tx.run.bind(tx);
      tx.run = async (fn, opciones) => {
        const inicio = performance.now();
        let error;
        try { return await run(fn, opciones); } catch (e) { error = e.code ?? e.name; throw e; }
        finally { linea({ t: 'tx', ms: Math.round(performance.now() - inicio), tope: opciones?.timeout, error }); }
      };
      const cronometrar = (clase, metodo, paso) => {
        const original = clase.prototype[metodo];
        if (!original && process.env.U515_SRC) return;
        clase.prototype[metodo] = async function (...args) {
          const inicio = performance.now();
          try { return await original.apply(this, args); } finally { linea({ t: 'paso', paso, ms: Math.round((performance.now() - inicio) * 10) / 10 }); }
        };
      };
      cronometrar(cargar('src/domains/store/orders/purchase-orders/purchase-orders.service').PurchaseOrdersService, 'callerTxFiscalContext', 'segunda_conexion');
      const { XlsxWorkerExtractor } = cargar(I + 'extract/tabular/xlsx.extractor');
      const extraer = XlsxWorkerExtractor.prototype.extract;
      XlsxWorkerExtractor.prototype.extract = async function* (...args) {
        const inicio = performance.now();
        let mayor = 0, filas = 0;
        this.opciones ??= this.options ?? {};
        this.options = { ...this.opciones, onOutcome: (o) => { this.opciones.onOutcome?.(o); linea({ t: 'hilo', heap_mib: Math.round(o.peak_heap_bytes / 1048576), en_espera: o.max_buffered_chunks }); } };
        for await (const trozo of extraer.apply(this, args)) { mayor = Math.max(mayor, trozo.rows.length); filas += trozo.rows.length; yield trozo; }
        linea({ t: 'lectura', ms: Math.round(performance.now() - inicio), mayor_mensaje: mayor, filas });
      };
    });
  }
}
`;

/** Lo que hace el builder swc de Nest con `nest-cli.docker.json`: sin tipos y sin specs. */
const COMPILADOR = `
const fs = require('node:fs'), path = require('node:path'), swc = require('@swc/core');
const opciones = {
  module: { type: 'commonjs' }, swcrc: false, sourceMaps: false,
  jsc: {
    target: 'es2021', keepClassNames: true,
    parser: { syntax: 'typescript', decorators: true, dynamicImport: true },
    transform: { legacyDecorator: true, decoratorMetadata: true, useDefineForClassFields: false },
  },
};
(function recorrer(de, a) {
  fs.mkdirSync(a, { recursive: true });
  for (const e of fs.readdirSync(de, { withFileTypes: true })) {
    const origen = path.join(de, e.name);
    if (e.isDirectory()) recorrer(origen, path.join(a, e.name));
    else if (/[.](json|md)$/.test(e.name)) fs.copyFileSync(origen, path.join(a, e.name));
    else if (/[.]ts$/.test(e.name) && !/[.](d|spec|e2e-spec|test)[.]ts$/.test(e.name)) {
      fs.writeFileSync(path.join(a, e.name.replace(/[.]ts$/, '.js')), swc.transformFileSync(origen, { ...opciones, filename: origen }).code);
    }
  }
})('/src', '/dist/src');
const playbooks = 'ai-engine/playbooks/content';
if (fs.existsSync('/src/' + playbooks)) fs.cpSync('/src/' + playbooks, '/dist/' + playbooks, { recursive: true });
fs.writeFileSync('/dist/.listo', '');
`;

/** Compila en el mismo contenedor de Linux donde va a correr, como la imagen; una carpeta por versión del código. */
function compilar(src: string): string {
  const huella = createHash('sha1');
  for (const e of fs.readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const { size, mtimeMs } = fs.statSync(path.join(e.parentPath, e.name));
    huella.update(`${e.parentPath}/${e.name}:${size}:${mtimeMs}\n`);
  }
  const destino = path.join(DIR, `dist-${huella.digest('hex').slice(0, 12)}`);
  if (fs.existsSync(path.join(destino, '.listo'))) return destino;
  fs.mkdirSync(destino, { recursive: true });
  docker('run', '--rm', '--network', 'none', '-e', 'NODE_PATH=/m', '-v', `${VOLUMEN}:/m:ro`, '-v', `${src}:/src:ro`, '-v', `${destino}:/dist`, '-v', `${DIR}:/u515:ro`, 'node:20-alpine', 'node', `/u515/${publicar('compilar.cjs', COMPILADOR)}`);
  return destino;
}

const MONTAJES = (dist: string): string[] => [
  '--network', RED, '--dns', '127.0.0.1', '--add-host', 'host.docker.internal:host-gateway',
  // Si se agota la memoria del equipo, muere la medición y no el contenedor de otro.
  '--oom-score-adj=1000',
  '--memory=2560m', '--memory-swap=3072m', '-e', `NODE_OPTIONS=--max-old-space-size=${HEAP_MB}`,
  '-e', 'NODE_PATH=/app/node_modules', '-e', 'U515_CONTENEDOR=1', '-w', '/app',
  '-v', `${dist}:/app/dist:ro`, '-v', `${VOLUMEN}:/app/node_modules:ro`, '-v', `${CLIENTE}:/cliente:ro`,
  '-v', `${path.join(BACKEND, 'package.json')}:/app/package.json:ro`, '-v', `${DIR}:/u515:ro`,
];

const precarga = publicar('precarga.cjs', PRECARGA);

interface Muestra { actual: number; estadistica: number; anon: number; swap: number; en: number }

/** El worker de producción en su contenedor, con su memoria segundo a segundo. */
class WorkerMedido {
  muestras: Muestra[] = [];
  eventos: any[] = [];
  registro: string[] = [];
  private hijos: ChildProcess[] = [];
  /** Falla cuando el worker muere, para no esperar un trabajo que nadie va a terminar. */
  muerte: Promise<never> = new Promise(() => undefined);
  private vigia?: NodeJS.Timeout;

  vive(): boolean {
    try { return docker('inspect', '-f', '{{.State.Running}}', WORKER) === 'true'; } catch { return false; }
  }

  /** Lo último que se supo de la memoria, para cuando ya no se le puede preguntar. */
  ultimos(): Record<string, unknown> {
    return { cgroup_mib: this.muestras.slice(-8).map((x) => Math.round(x.estadistica)), node_mib: this.eventos.filter((x) => x.t === 'memoria' || x.t === 'limpieza').slice(-12), ultimas_lineas: execFileSync('sh', ['-c', `docker logs --tail 400 ${WORKER} 2>&1 | grep -v '^@@' | tail -12`], { encoding: 'utf8' }) };
  }

  async arrancar(modelo: string, dist: string): Promise<number> {
    execFileSync('docker', ['rm', '-f', WORKER], { stdio: 'ignore' });
    const inicio = Date.now();
    // Por IP: con un nombre, el SDK de AWS antepone el bucket al dominio.
    const ip = docker('run', '--rm', '--add-host', 'host.docker.internal:host-gateway', 'node:20-alpine', 'getent', 'hosts', 'host.docker.internal').split(/\s+/)[0];
    const afuera = (url: string): string => url.replace('127.0.0.1', ip);
    const variables: Record<string, string> = {
      VENDIX_PROCESS_ROLE: 'worker', PORT: '3000', DATABASE_URL: `postgresql://vendix:vendix@${PG}:5432${new URL(process.env.DATABASE_URL!).pathname}`,
      REDIS_HOST: REDIS, REDIS_PORT: '6379', AWS_ENDPOINT_URL: afuera(process.env.AWS_ENDPOINT_URL!), U515_MODELO: afuera(modelo), U515_SRC: process.env.U515_SRC ?? '',
    };
    for (const k of ['NODE_ENV', 'REDIS_PASSWORD', 'REDIS_DB', 'JWT_SECRET', 'JWT_REFRESH_SECRET', 'JWT_EXPIRES_IN', 'JWT_REFRESH_EXPIRES_IN', 'PAYMENT_ENCRYPTION_KEY', 'BASE_DOMAIN', 'FRONTEND_URL', 'STORE_GATE_ENFORCE', 'AWS_REGION', 'AWS_S3_BUCKET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'EMAIL_PROVIDER', 'MESSAGING_DRY_RUN', 'MONITOR_ENABLED']) variables[k] = process.env[k] ?? '';
    docker('run', '-d', '--name', WORKER, '--stop-timeout', '60', ...MONTAJES(dist), ...Object.entries(variables).flatMap(([k, v]) => ['-e', `${k}=${v}`]), 'node:20-alpine', 'node', '-r', `/u515/${precarga}`, 'dist/src/main.js');
    let listo = false;
    this.seguir('docker', ['logs', '-f', WORKER], (l) => {
      if (l.startsWith('@@')) this.eventos.push({ ...JSON.parse(l.slice(2)), en: Date.now() });
      else {
        if (l.includes('WORKER_READY')) listo = true;
        if (/WARN|ERROR|FATAL|Error/.test(l)) this.registro.push(l.slice(0, 600));
      }
    });
    while (!listo) {
      if (Date.now() - inicio > 300_000 || docker('inspect', '-f', '{{.State.Running}}', WORKER) !== 'true') {
        throw new Error(`El worker no arrancó:\n${docker('logs', '--tail', '40', WORKER)}\n${this.registro.slice(-10).join('\n')}`);
      }
      await espera(500);
    }
    this.seguir('docker', ['exec', WORKER, 'sh', '-c', "cd /sys/fs/cgroup; while :; do echo $(cat memory.current memory.swap.current) $(grep -E '^(anon|inactive_file) ' memory.stat); sleep 0.25; done"], (l) => {
      const p = l.split(/\s+/);
      const de = (k: string): number => Number(p[p.indexOf(k) + 1]) / MIB;
      const actual = Number(p[0]) / MIB;
      if (p.length === 6) this.muestras.push({ actual, estadistica: actual - de('inactive_file'), anon: de('anon'), swap: Number(p[1]) / MIB, en: Date.now() });
    });
    this.muerte = new Promise((_, rechazar) => {
      this.vigia = setInterval(() => {
        execFile('docker', ['inspect', '-f', '{{.State.Running}} {{.State.OOMKilled}} {{.State.ExitCode}}', WORKER], (error, salida) => {
          if (error || !salida.startsWith('false')) return;
          rechazar(new Error(`El worker murió (sin memoria: ${salida.trim().split(' ')[1]}, salida ${salida.trim().split(' ')[2]})`));
        });
      }, 5_000);
    });
    this.muerte.catch(() => clearInterval(this.vigia));
    return Date.now() - inicio;
  }

  private seguir(orden: string, args: string[], linea: (l: string) => void): void {
    const hijo = spawn(orden, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.hijos.push(hijo);
    for (const flujo of [hijo.stdout!, hijo.stderr!]) {
      let resto = '';
      flujo.on('data', (d: Buffer) => {
        const partes = (resto + d.toString('utf8')).split('\n');
        resto = partes.pop()!;
        partes.forEach(linea);
      });
    }
  }

  /** Desde aquí: pico de memoria (la cifra de `docker stats`), transacciones y lecturas. */
  marcar(): () => Record<string, unknown> {
    const [m, v, r] = [this.muestras.length, this.eventos.length, this.registro.length];
    return () => {
      const muestras = this.muestras.slice(m);
      const eventos = this.eventos.slice(v);
      // Sin muestras no hay cifra: `null`, nunca 0.
      const pico = (k: keyof Muestra): number | null => (muestras.length ? Math.round(muestras.reduce((a, x) => Math.max(a, x[k]), 0)) : null);
      const mayor = (t: string, k: string): number | null => eventos.filter((x) => x.t === t).reduce((a, x) => Math.max(a ?? 0, x[k]), null as number | null);
      const redondo = (x?: Muestra): number | null => (x ? Math.round(x.estadistica) : null);
      const tx = eventos.filter((x) => x.t === 'tx');
      // De quién es el pico: cuándo cayó, qué tenía Node y si se estaban entregando filas de un libro.
      const cima = muestras.reduce((a, x) => (!a || x.estadistica > a.estadistica ? x : a), undefined as Muestra | undefined);
      const node = cima && eventos.filter((x) => x.t === 'memoria' && x.en <= cima.en).at(-1);
      const enElPico = cima && {
        a_los_s: seg(cima.en - muestras[0].en),
        heap: node?.heap,
        fuera_del_heap: node?.fuera,
        leyendo: eventos.some((x) => x.t === 'lectura' && x.en >= cima.en && x.en - x.ms <= cima.en),
      };
      const ms = tx.map((x) => x.ms).sort((a, b) => a - b);
      return {
        memoria_mib: { muestras: muestras.length, inicio: redondo(muestras[0]), pico: pico('estadistica'), pico_rss_anonimo: pico('anon'), pico_con_cache: pico('actual'), fin: redondo(muestras.at(-1)), tope: TOPE_MIB, en_el_pico: enElPico },
        // Sin swap en el equipo, `--memory-swap` no actúa: un 0 no demuestra nada.
        swap_mib: this.equipoConSwap() ? pico('swap') : 'no comprobable: el equipo no tiene swap',
        transacciones: { n: ms.length, p50: ms[Math.floor(ms.length / 2)], p95: ms[Math.floor(ms.length * 0.95)], max: ms.at(-1), con_error: tx.filter((x) => x.error).map((x) => x.error) },
        node_mib: {
          en_uso_tras_limpiar: mayor('limpieza', 'heap'),
          // Lo que sigue ocupado fuera del heap justo después de limpiar: archivos retenidos, no basura.
          fuera_tras_limpiar: mayor('limpieza', 'fuera'),
          heap: mayor('memoria', 'heap'),
          fuera_del_heap: mayor('memoria', 'fuera'),
          limpiezas: eventos.filter((x) => x.t === 'limpieza').length,
        },
        pasos: this.pasos(eventos),
        // Límite de una lectura: 120 s (`xlsxParseTimeoutMs`).
        lectura_mas_larga_s: eventos.some((x) => x.t === 'lectura') ? seg(mayor('lectura', 'ms')!) : null,
        lecturas: eventos.filter((x) => x.t === 'hilo' || x.t === 'lectura').map(({ en: _en, ...x }) => x),
        ...this.limites(),
        avisos: this.registro.slice(r).slice(0, 8),
        // Lo que dijo el worker, también cuando se acabó el tiempo. Qué filas quedaron sin inventario: `avisos_inventario`.
        registro_inventario: this.registro.slice(r).filter((x) => /stock/i.test(x)).slice(0, 8),
      };
    };
  }

  private pasos(eventos: any[]): Record<string, unknown> | undefined {
    const por: Record<string, { n: number; total_ms: number; max_ms: number }> = {};
    for (const x of eventos.filter((y) => y.t === 'paso')) {
      const p = (por[x.paso] ??= { n: 0, total_ms: 0, max_ms: 0 });
      por[x.paso] = { n: p.n + 1, total_ms: Math.round(p.total_ms + x.ms), max_ms: Math.max(p.max_ms, x.ms) };
    }
    return Object.keys(por).length ? por : undefined;
  }

  private conSwap?: boolean;
  private equipoConSwap(): boolean {
    return (this.conSwap ??= Number(/SwapTotal:\s+(\d+)/.exec(docker('exec', WORKER, 'cat', '/proc/meminfo'))?.[1]) > 0);
  }

  limites(): Record<string, unknown> {
    const eventos = docker('exec', WORKER, 'cat', '/sys/fs/cgroup/memory.events');
    return { oom_kill: Number(/oom_kill (\d+)/.exec(eventos)?.[1]), tope_alcanzado: Number(/\nmax (\d+)/.exec(eventos)?.[1]) };
  }

  parar(): void {
    clearInterval(this.vigia);
    this.hijos.forEach((h) => h.kill());
    // Como el despliegue (`--stop-timeout 60`): un trabajo a medias guarda por dónde iba.
    execFileSync('docker', ['stop', '-t', '60', WORKER], { stdio: 'ignore' });
    execFileSync('docker', ['rm', '-f', WORKER], { stdio: 'ignore' });
  }
}

// ─── El modelo de IA simulado ───────────────────────────────────────────────

/**
 * Habla el protocolo de OpenAI. Tarda `latencia_ms` por llamada: 12 s es el p50
 * de `invoice_ocr` con gemini-2.5-flash-lite en los registros locales. NO mide
 * al proveedor; sirve para la memoria y para el tiempo propio de Vendix.
 */
class ModeloSimulado {
  llamadas = 0;
  enVuelo = 0;
  maximo = 0;
  latencia_ms = Number(process.env.U515_LATENCIA_MS ?? (ESCALA < 1 ? 300 : 12_000));
  filas = 40;
  /** Con una factura, cada página trae el mismo encabezado y sus líneas siguen la cuenta. */
  factura: { encabezado: [string, string][]; linea: (i: number) => (string | number)[]; columnas: string[] } | null = null;
  private lineas = 0;
  facturar(factura: ModeloSimulado['factura']): void {
    this.factura = factura;
    this.lineas = 0;
  }
  url = '';
  private servidor = http.createServer((req, res) => {
    const partes: Buffer[] = [];
    req.on('data', (d) => partes.push(d));
    req.on('end', async () => {
      const cuerpo = Buffer.concat(partes).toString('utf8');
      const imagenes = cuerpo.split('data:image/').length - 1;
      this.llamadas++;
      this.maximo = Math.max(this.maximo, ++this.enVuelo);
      await espera(this.latencia_ms);
      this.enVuelo--;
      const lote = this.llamadas;
      const paginas = Math.max(1, imagenes);
      const { factura } = this;
      const tables = factura ? Array.from({ length: paginas }, (_, p) => ({
        page: p + 1, headers: factura.columnas, rows: Array.from({ length: this.filas }, () => factura.linea(++this.lineas)), uncertain_cells: [],
      })) : Array.from({ length: paginas }, (_, p) => ({
        page: p + 1, headers: ['Código', 'Nombre', 'Precio', 'Costo'],
        rows: Array.from({ length: this.filas }, (_f, i) => [`PDF-${lote}-${p}-${i}`, `Artículo leído ${lote} ${p} ${i}`, 5000, 2000]), uncertain_cells: [],
      }));
      const content = cuerpo.includes('raw tables') ? JSON.stringify({
        document_kind: factura ? 'invoice' : 'list', tables, warnings: [],
        document_header: factura ? tables.flatMap(({ page }) => factura.encabezado.map(([key, value]) => ({ key, value, page }))) : [],
      }) : '{}';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `sim-${lote}`, object: 'chat.completion', created: 0, model: 'simulado', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }], usage: { prompt_tokens: 3_000, completion_tokens: 3_500, total_tokens: 6_500 } }));
    });
  });

  async abrir(): Promise<void> {
    await new Promise<void>((r) => this.servidor.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.servidor.address() as any).port}`;
  }
  cerrar(): void {
    this.servidor.closeAllConnections();
    this.servidor.close();
  }
}

// ─── Archivos ───────────────────────────────────────────────────────────────

type Fila = (string | number | null)[];
const cod = (i: number): string => String(i).padStart(6, '0');

async function libro(nombre: string, hoja: string, cabecera: string[], filas: number, fila: (i: number) => Fila, previas: Fila[] = []): Promise<Archivo> {
  const salida = path.join(DIR, `${process.pid}-${nombre}`);
  const w = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: salida, useSharedStrings: true });
  const h = w.addWorksheet(hoja);
  for (const f of [...previas, cabecera]) h.addRow(f).commit();
  for (let i = 1; i <= filas; i++) {
    h.addRow(fila(i)).commit();
    if (i % 2_000 === 0) await new Promise((r) => setImmediate(r));
  }
  h.commit();
  await w.commit();
  const contenido = fs.readFileSync(salida);
  fs.rmSync(salida);
  return { nombre, contenido };
}

const productos = (filas: number, prefijo: string, cantidad = true): Promise<Archivo> =>
  libro(`${prefijo}.xlsx`, 'Productos', ['Código', 'Nombre', 'Precio', 'Costo', ...(cantidad ? ['Cantidad'] : []), 'Categoría'], filas, (i) => [
    `${prefijo}-${cod(i)}`, `Artículo ${prefijo} ${i}`, 5_000, 2_000, ...(cantidad ? [5] : []), `Categoría ${i % 12}`,
  ]);

/** Un producto y sus tres tallas cada cuatro filas; la cantidad va en cada talla. */
const conVariantes = (filas: number, prefijo: string): Promise<Archivo> =>
  libro(`${prefijo}.xlsx`, 'Productos', ['SKU', 'Nombre', 'Precio de venta', 'Costo', 'Cantidad', 'SKU padre', 'Talla'], filas, (i) => {
    const producto = Math.ceil(i / 4);
    const talla = (i - 1) % 4;
    const padre = `${prefijo}-${cod(producto)}`;
    return talla === 0
      ? [padre, `Artículo ${prefijo} ${producto}`, 5_000, 2_000, null, null, null]
      : [`${padre}-${talla}`, `Artículo ${prefijo} ${producto}`, 5_000, 2_000, 5, padre, ['S', 'M', 'L'][talla - 1]];
  });

const clientes = (filas: number, p: string): Promise<Archivo> =>
  libro(`${p}.xlsx`, 'Clientes', ['Nombre completo', 'Documento', 'Correo', 'Celular'], filas, (i) => [`Persona ${p} ${i}`, String(1_000_000_000 + i), `persona${i}@${p.toLowerCase()}.test`, `300${String(i).padStart(7, '0')}`]);

/** Exportación de un ERP: 40 columnas, un tercio de texto; con `huecos`, una de cada tantas celdas va vacía. */
const ancho = (filas: number, prefijo: string, columnas = 40, huecos = 0): Promise<Archivo> =>
  libro(`ancho-${prefijo}.xlsx`, 'Productos', ['Código', 'Nombre', 'Precio', 'Costo', ...Array.from({ length: columnas - 4 }, (_, c) => `Dato adicional ${c + 1}`)], filas, (i) => [
    `${prefijo}-${cod(i)}`, `Artículo ${prefijo} ${i}`, 5_000, 2_000,
    ...Array.from({ length: columnas - 4 }, (_, c) => (huecos && (i + c) % huecos === 0 ? null : c % 3 === 0 ? `Texto ${c} ${i % 500}` : (i * (c + 7)) % 100_000)),
  ]);

/** PDF «escaneado»: cada página es una foto, sin texto. */
async function escaneado(paginas: number, bytesPorPagina: number): Promise<Buffer> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const [sharp, PDFDocument] = [require('sharp'), require('pdfkit')];
  const fotos: Buffer[] = [];
  for (let i = 0; i < 4; i++) {
    let foto: Buffer = Buffer.alloc(0);
    for (const quality of [15, 25, 40, 55, 70, 80, 85, 88, 92]) {
      const otra = await sharp({ create: { width: 1240, height: 1754, channels: 3, background: '#eeeeee', noise: { type: 'gaussian', mean: 200, sigma: 25 } } }).jpeg({ quality }).toBuffer();
      if (foto.length && otra.length > bytesPorPagina) break;
      foto = otra;
    }
    fotos.push(foto);
  }
  const doc = new PDFDocument({ autoFirstPage: false, size: 'A4', margin: 0 });
  const partes: Buffer[] = [];
  doc.on('data', (d: Buffer) => partes.push(d));
  const fin = new Promise((r) => doc.on('end', r));
  for (let i = 0; i < paginas; i++) doc.addPage().image(fotos[i % 4], 0, 0, { width: 595 });
  doc.end();
  await fin;
  return Buffer.concat(partes);
}

// ─── El recorrido ───────────────────────────────────────────────────────────

describe('u5-15 · medición con 10.000 y 50.000 filas', () => {
  let e: EntornoB1;
  let w: WorkerMedido;
  const modelo = new ModeloSimulado();
  let atascados: string[] = [];
  let colas: QueueEvents[] = [];
  let dist = '';

  beforeAll(async () => {
    const ajenas = FASES.filter((f) => !CONOCIDAS.includes(f));
    if (!FASES.length || ajenas.length) throw new Error(`${ajenas.length ? `U515_FASES pide fases que no existen: ${ajenas.join(', ')}` : 'Falta U515_FASES'}. Las que hay: ${CONOCIDAS.join(', ')}`);
    process.env.B1_ROL = 'api';
    fs.cpSync(process.env.B1_PRISMA_CLIENT!, CLIENTE, { recursive: true, dereference: true });
    dist = compilar(process.env.U515_SRC ?? path.join(BACKEND, 'src'));
    fs.mkdirSync(CLIENTE, { recursive: true });
    for (const c of [PG, REDIS]) if (docker('ps', '-q', '-f', `name=^${c}$`) === '') throw new Error(`No está corriendo ${c}: prepara el entorno con preparar.sh y las mismas variables B1_PG y B1_REDIS`);
    try { docker('network', 'create', RED); } catch { /* ya estaba */ }
    for (const c of [PG, REDIS]) try { docker('network', 'connect', RED, c); } catch { /* ya estaba */ }
    if (FASES.every((f) => SIN_WORKER.includes(f))) return; // solo el hilo, sin API ni worker
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(path.join(DIR, precarga))((p: string) => require(p));
    await modelo.abrir();
    const pedir = globalThis.fetch;
    globalThis.fetch = ((url: any, opciones: any) => pedir(typeof url === 'string' ? url.replace('https://openrouter.ai', modelo.url) : url, opciones)) as typeof fetch;
    // La cadena sigue en otra corrida y ahí necesita los archivos originales.
    if (FASES.some((f) => f.startsWith('cadena'))) {
      if (FASES.includes('cadena')) fs.rmSync(S3_CADENA, { recursive: true, force: true });
      process.env.B1_S3_DIR = S3_CADENA;
    }
    e = await levantar();
    await conectarModelo();
    w = enMarcha = new WorkerMedido();
    anotar('arranque', { worker_listo_s: seg(await w.arrancar(modelo.url, dist)) });
    colas = ['import-analyze', 'import-analyze-ai', 'import-apply', 'ai-scan'].map((cola) => {
      const q = new QueueEvents(cola, { connection: { host: '127.0.0.1', port: Number(process.env.B1_REDIS_PORT) } });
      q.on('stalled', ({ jobId }) => atascados.push(`${cola}:${jobId}`));
      return q;
    });
  });
  afterAll(async () => {
    w?.parar();
    await Promise.all(colas.map((q) => q.close().catch(() => undefined)));
    modelo.cerrar();
    await e?.cerrar();
  });

  async function conectarModelo(): Promise<void> {
    const { rows } = await e.sql.query(
      `INSERT INTO ai_engine_configs (provider, sdk_type, label, model_id, base_url, api_key_ref, settings)
       VALUES ('OpenRouter', 'openai_compatible', 'Simulado u5-15', 'simulado', 'https://openrouter.ai/api/v1', 'simulado', '{"supports_vision": true}')
       ON CONFLICT (provider, model_id) DO UPDATE SET is_active = true RETURNING id`,
    );
    await e.sql.query('UPDATE ai_engine_applications SET config_id = $1, is_active = true', [rows[0].id]);
  }

  /** Responde cada tarjeta con `elegir` o con su primera opción que no sea cancelar. */
  async function responder(imp: Importacion, elegir: Record<string, (d: any) => string> = {}): Promise<Record<string, number>> {
    const tiempos: Record<string, number> = {};
    for (let i = 0; i < 15; i++) {
      const carta = (await imp.decisiones()).find((d) => d.status === 'open');
      if (!carta) return tiempos;
      const valor = elegir[carta.kind]?.(carta) ?? carta.options.find((o: any) => !['skip', 'exclude', 'cancel'].includes(o.value))?.value;
      if (valor === undefined) throw new Error(`Tarjeta sin opción: ${JSON.stringify(carta).slice(0, 900)}`);
      await imp.ver();
      const res = await conPerfil(`tarjeta-${carta.kind}`, () => imp.exigir('PATCH', `/decisions/${carta.id}`, { revision: imp.vista.revision, value: valor, ...(carta.requires_typed_confirmation ? { typed_confirmation: 'CARGAR' } : {}) }));
      tiempos[`${carta.kind}${tiempos[carta.kind] === undefined ? '' : `_${i}`}`] = seg(res.ms);
      await imp.asentar(HORA);
    }
    throw new Error('Las tarjetas no se cierran');
  }

  async function editarCelda(imp: Importacion, destino: string, campo: string, valor: string): Promise<number> {
    const tabla = imp.tabla(destino).table_id;
    const cruda = (await imp.exigir('GET', `/tables/${tabla}/columns`)).data;
    const columna = (cruda.columns ?? cruda).find((c: any) => c.field === campo);
    const [fila] = (await imp.exigir('GET', `/tables/${tabla}/rows?page=1&page_size=50`)).data.rows;
    await imp.ver();
    return seg((await imp.exigir('PATCH', `/tables/${tabla}/rows/${encodeURIComponent(fila.row_ref)}`, { revision: imp.vista.revision, cells: { [columna.ref ?? columna.column]: valor } })).ms);
  }

  async function abrir(t: Tienda, archivo: Archivo): Promise<Importacion> {
    const imp = await new Importacion(e, t).crear();
    await imp.subir(archivo);
    return imp;
  }

  async function analizar(imp: Importacion): Promise<number> {
    await imp.ver();
    const inicio = performance.now();
    const res = await imp.exigir('POST', '/analyze', { revision: imp.vista.revision });
    imp.tiempos.peticion_analizar = res.ms;
    await imp.asentar(HORA);
    imp.tiempos.analizar = performance.now() - inicio;
    return seg(imp.tiempos.analizar);
  }

  async function deshacer(imp: Importacion, maxMs = Number(process.env.U515_DESHACER_MIN ?? 180) * 60_000): Promise<Record<string, unknown>> {
    // Uno que quedó a medias en otra corrida ya está pedido: solo se espera.
    const sigue = imp.vista?.status === 'reverting';
    const previa = sigue ? { ms: 0 } : await conPerfil('vista-previa', () => imp.exigir('POST', '/revert/preview', { scope: 'all' }));
    const inicio = performance.now();
    const res = sigue ? { ms: 0 } : await imp.exigir('POST', '/revert', { scope: 'all' });
    for (;;) {
      const { rows } = await e.sql.query('SELECT v.status, v.counts FROM import_reverts v JOIN import_runs r ON r.id = v.run_id WHERE r.public_id = $1 ORDER BY v.id DESC LIMIT 1', [imp.id]);
      // Si no acaba en el tiempo dado, se anota hasta dónde llegó (`estado: running`).
      if (rows[0] && (!['previewing', 'queued', 'running'].includes(rows[0].status) || performance.now() - inicio > maxMs)) {
        return { vista_previa_s: seg(previa.ms), peticion_s: seg(res.ms), deshacer_s: seg(performance.now() - inicio), estado: rows[0].status, cuentas: rows[0].counts };
      }
      await espera(500);
    }
  }

  /** De cada importación, los productos que quedaron sin inventario y por qué: el registro del worker no siempre lo dice. */
  const sinInventario = async (...cargas: Importacion[]): Promise<unknown[]> =>
    (await Promise.all(cargas.map((imp) => new Base(e, imp.tienda).sinInventario(imp.id)))).flat();
  const recuento = (imp: Importacion): unknown => ({ total: imp.vista.tally?.total, estado: imp.vista.status });

  // ── F0 ──

  fase('reposo', async () => {
    const parar = w.marcar();
    await espera(ESCALA < 1 ? 10_000 : 120_000);
    const stats = docker('stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}} {{.MemPerc}} {{.CPUPerc}}', WORKER);
    anotar('reposo', { docker_stats: stats, host: docker('info', '--format', '{{.Architecture}} {{.NCPU}} cpu {{.MemTotal}} bytes'), ...parar() });
  });

  // ── F1: solo el hilo que lee el Excel, sin Nest alrededor ──

  fase('anchos', async () => {
    const leer = publicar('leer.cjs', `
      const fs = require('fs');
      const T = require('src/domains/store/imports/extract/tabular/tabular-worker');
      const { countWorkbookRows } = require('src/domains/store/imports/extract/tabular/xlsx.extractor');
      const { assertWorkbookFits } = require('src/domains/store/imports/extract/tabular/zip-guard');
      (async () => {
        const [archivo, heap, modo, tamano] = process.argv.slice(2);
        for (let i = 0; i < 60 && fs.statSync(archivo, { throwIfNoEntry: false })?.size !== +tamano; i++) await new Promise((r) => setTimeout(r, 250));
        const bytes = fs.readFileSync(archivo);
        let pico = 0; const reloj = setInterval(() => (pico = Math.max(pico, process.memoryUsage.rss())), 50);
        const inicio = Date.now(); const o = { heap_mb: +heap, modo };
        try {
          if (modo === 'guarda') assertWorkbookFits(bytes);
          else if (modo === 'conteo') { let r; const c = await countWorkbookRows(bytes, 'a.xlsx', { onOutcome: (x) => (r = x) }); o.filas = c.rows; o.heap_mib = Math.round(r.peak_heap_bytes / 1048576); }
          else {
            o.filas = 0; o.mayor_mensaje = 0;
            for await (const t of T.runTabularWorker({ mode: 'xlsx_extract', bytes, heapMb: +heap, timeoutMs: 600000, options: { sheetRows: 100002, maxRows: 100000, skipHidden: false } }, (r) => (o.heap_mib = Math.round(r.peak_heap_bytes / 1048576)))) { o.filas += t.rows.length; o.mayor_mensaje = Math.max(o.mayor_mensaje, t.rows.length); }
          }
        } catch (error) { o.error = error.reason ?? error.code ?? error.message; o.mensaje = error.message; }
        clearInterval(reloj);
        console.log('@@' + JSON.stringify({ ...o, segundos: (Date.now() - inicio) / 1000, rss_proceso_mib: Math.round(pico / 1048576) }));
        process.exit(0);
      })();`);
    const run = promisify(execFile);
    for (const [filas, columnas, huecos] of [[10_000, 40, 0], [50_000, 40, 0], [100_000, 6, 0], [100_000, 20, 0], [100_000, 40, 0], [100_000, 40, 8]]) {
      const a = await ancho(n(filas), `F${filas / 1000}x${columnas}`, columnas, huecos);
      const libroAncho = publicar('ancho.xlsx', a.contenido);
      const ruta = path.join(DIR, libroAncho);
      const descomprimido = Number(/(\d+)\s+\d+ files?/.exec(execFileSync('unzip', ['-l', ruta], { encoding: 'utf8' }).split('\n').slice(-2).join(' '))?.[1]) / MIB;
      const pasos: unknown[] = [];
      for (const [heap, modo] of [['512', 'guarda'], ['512', 'conteo'], ['512', 'extraer'], ['1024', 'extraer'], ['1536', 'extraer']]) {
        const salida = await run('docker', ['run', '--rm', ...MONTAJES(dist), '-e', 'U515_SUELTO=1', 'node:20-alpine', 'node', '-r', `/u515/${precarga}`, `/u515/${leer}`, `/u515/${libroAncho}`, heap, modo, String(a.contenido.length)], { maxBuffer: 32 * MIB }).then((r) => r.stdout, (x) => `@@${JSON.stringify({ heap, modo, error: 'proceso', codigo: x.code, texto: String(x.stderr).slice(-300) })}`);
        const paso = JSON.parse(salida.split('\n').find((l) => l.startsWith('@@'))!.slice(2));
        pasos.push(paso);
        // Con más memoria solo se repite lo que no cupo.
        if (modo === 'extraer' && !paso.error) break;
      }
      anotar('anchos', { filas: n(filas), columnas, una_vacia_de_cada: huecos, archivo_mb: +(a.contenido.length / MIB).toFixed(1), descomprimido_mb: Math.round(descomprimido), pasos });
      fs.rmSync(ruta);
    }
  });

  // Lo que agrega el hilo lector por sí solo: la memoria anónima del contenedor sobre la que había antes de leer,
  // con el libro ya en memoria. Incluye las librerías que carga el hilo. Para comparar compartido y copiado se suma la
  // partida: el compartido ya trae su copia, y la del copiado se hace al empezar a leer.
  fase('hilo-solo', async () => {
    const leer = publicar('hilo-solo.cjs', `
      const fs = require('fs');
      const T = require('src/domains/store/imports/extract/tabular/tabular-worker');
      const anon = () => Number(/^anon (\\d+)/m.exec(fs.readFileSync('/sys/fs/cgroup/memory.stat', 'utf8'))[1]) / 1048576;
      (async () => {
        const [archivo, modo, tamano] = process.argv.slice(2);
        for (let i = 0; i < 60 && fs.statSync(archivo, { throwIfNoEntry: false })?.size !== +tamano; i++) await new Promise((r) => setTimeout(r, 250));
        const leido = fs.readFileSync(archivo);
        const bytes = modo === 'compartido' ? T.sharedBytes(leido) : leido;
        await new Promise((r) => setTimeout(r, 1000));
        const partida = anon(); let pico = partida; const reloj = setInterval(() => (pico = Math.max(pico, anon())), 50);
        const inicio = Date.now(); const o = { archivo: modo, filas: 0 };
        for await (const t of T.runTabularWorker({ mode: 'xlsx_extract', bytes, heapMb: 512, timeoutMs: 600000, options: { sheetRows: 100002, maxRows: 100000, skipHidden: false } }, (r) => (o.hilo_heap_mib = Math.round(r.peak_heap_bytes / 1048576)))) o.filas += t.rows.length;
        clearInterval(reloj);
        console.log('@@' + JSON.stringify({ ...o, partida_mib: Math.round(partida), anon_extra_mib: Math.round(pico - partida), segundos: (Date.now() - inicio) / 1000 }));
        process.exit(0);
      })();`);
    const a = await ancho(n(100_000), 'HILO', 40, 8);
    const libroAncho = publicar('hilo.xlsx', a.contenido);
    for (let i = 0; i < Number(process.env.U515_VECES ?? 3); i++) {
      for (const modo of ['compartido', 'copiado']) {
        const { stdout } = await promisify(execFile)('docker', ['run', '--rm', ...MONTAJES(dist), '-e', 'U515_SUELTO=1', 'node:20-alpine', 'node', '-r', `/u515/${precarga}`, `/u515/${leer}`, `/u515/${libroAncho}`, modo, String(a.contenido.length)], { maxBuffer: 32 * MIB });
        anotar('hilo-solo', { columnas: 40, ...JSON.parse(stdout.split('\n').find((l) => l.startsWith('@@'))!.slice(2)) });
      }
    }
    fs.rmSync(path.join(DIR, libroAncho));
  });

  // De qué está hecha la memoria: cada librería, cada cliente de Prisma y lo que retiene la lectura de un PDF, sin worker.
  // Todo después de limpiar. Con `U515_SRC` se repite sobre otro código. Usa el lector real con un almacén que no guarda.
  fase('partes', async () => {
    const medir = `
      const limpio = async () => { for (let i = 0; i < 3; i++) { gc(); await new Promise((r) => setTimeout(r, 20)); } const m = process.memoryUsage(); return { heap: m.heapUsed / 1048576, fuera: m.arrayBuffers / 1048576 }; };
      const uno = (x) => Math.round(x * 10) / 10;
      const decir = (datos) => console.log('@@' + JSON.stringify(datos));`;
    const guiones: [string, string, string[]][] = [
      ['librerias', `${medir}
        (async () => { const heap_mib = {}; for (const p of process.argv.slice(2)) { const a = await limpio(); require(p); heap_mib[p] = uno((await limpio()).heap - a.heap); } decir({ heap_mib }); process.exit(0); })();`, ['exceljs', 'adm-zip', 'csv-parse', 'sharp']],
      ['prisma', `${medir}
        (async () => {
          const { PrismaClient } = require('@prisma/client'), { PrismaPg } = require('@prisma/adapter-pg'), { Pool } = require('pg');
          const vivos = [], partida = (await limpio()).heap, heap_mib = [];
          for (let i = 0; i < 4; i++) { const p = new PrismaClient({ adapter: new PrismaPg(new Pool({ connectionString: process.argv[2], max: 1 })) }); vivos.push(p); await p.products.findFirst({ select: { id: true } }); heap_mib.push(uno((await limpio()).heap - partida)); }
          decir({ partida_mib: uno(partida), heap_mib, clientes: vivos.length }); process.exit(0);
        })();`, [`postgresql://vendix:vendix@${PG}:5432${new URL(process.env.DATABASE_URL!).pathname}`]],
      ['lectura-ia', `${medir}
        (async () => {
          const { DocumentPagesService } = require('src/common/ai-ingest/documents/document-pages.service');
          const L = require('src/domains/store/imports/extract/document/page-range.preparer');
          const servicio = new DocumentPagesService(), [archivo] = process.argv.slice(2), fuera_mib = {};
          const anotar = async (que) => { fuera_mib[que] = uno((await limpio()).fuera); };
          await anotar('partida');
          let original;
          const abrir = async () => {
            const bajado = require('fs').readFileSync(archivo); original = new WeakRef(bajado.buffer);
            const pdf = await servicio.openPdf(bajado); L.releaseDownload?.(bajado); return pdf;
          };
          // Antes de u5-48 el lector recibía el PDF ya abierto y lo cerraba quien lo usaba.
          const abierto = L.releaseDownload ? null : await abrir();
          const lector = new L.PdfPageRangePreparer(servicio, { putObjectEncrypted: async () => undefined }, abierto ?? abrir, { organization_id: 1, store_id: 1, public_id: 'x', source_id: 1 }, Array.from({ length: 50 }, (_, i) => i + 1));
          for (let p = 1; p <= 50; p += 2) { await lector.get([p, p + 1]); if (p % 10 === 1) await anotar('paginas_' + (p + 9)); }
          await anotar('ultima_pagina'); const original_mib = uno((original.deref()?.byteLength ?? 0) / 1048576);
          await (abierto ?? lector).close(); await anotar('cerrado');
          decir({ pdf_mib: uno(require('fs').statSync(archivo).size / 1048576), fuera_mib, original_mib }); process.exit(0);
        })().catch((e) => { decir({ error: String(e?.stack ?? e).slice(0, 500) }); process.exit(0); });`, []],
    ];
    const pdf = publicar('partes.pdf', await escaneado(50, 1.11 * MIB));
    for (const [parte, guion, args] of guiones) {
      const archivo = publicar(`partes-${parte}.cjs`, guion);
      const { stdout } = await promisify(execFile)('docker', ['run', '--rm', ...MONTAJES(dist), '-e', 'U515_SUELTO=1', 'node:20-alpine', 'node', '--expose-gc', '-r', `/u515/${precarga}`, `/u515/${archivo}`, ...(parte === 'lectura-ia' ? [`/u515/${pdf}`] : args)], { maxBuffer: 32 * MIB });
      const medido = JSON.parse(stdout.split('\n').find((l) => l.startsWith('@@'))!.slice(2));
      anotar('partes', { parte, ...medido });
      if (medido.error) throw new Error(`partes/${parte}: ${medido.error}`);
    }
    fs.rmSync(path.join(DIR, pdf));
  });

  // ── F2: 10.000 de principio a fin ──

  async function ciclo(caso: string, filas: number, conDeshacer: boolean, hacer = productos, asientos = filas): Promise<void> {
    const t = await crearTienda(e);
    const archivo = await hacer(filas, caso);
    const imp = await abrir(t, archivo);
    const m1 = w.marcar();
    const analisis_s = await analizar(imp);
    const tarjetas_s = await responder(imp, { column_movement: () => 'initial_stock' });
    const abrir_s = seg((await imp.exigir('GET', '')).ms);
    const editar_s = [await editarCelda(imp, 'products', 'name', 'Editado 1'), await editarCelda(imp, 'products', 'name', 'Editado 2')];
    anotar(`${caso}-analisis`, { filas, archivo_mb: +(archivo.contenido.length / MIB).toFixed(1), subir_s: seg(imp.tiempos.subir), peticion_analizar_s: seg(imp.tiempos.peticion_analizar), analisis_s, tarjetas_s, abrir_s, editar_s, ...m1() });
    const m2 = w.marcar();
    const antes = atascados.length;
    await imp.cargar({}, 3 * HORA);
    anotar(`${caso}-carga`, { filas, carga_s: seg(imp.tiempos.cargar), ms_por_fila: +(imp.tiempos.cargar / filas).toFixed(1), existencias: await new Base(e, t).existencias(), asientos: await new Base(e, t).asentados(asientos, 60_000), variantes: await new Base(e, t).numero('SELECT count(*) FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.store_id = $1', [t.store_id]), ...(recuento(imp) as object), avisos_inventario: await sinInventario(imp), atascados: atascados.slice(antes), ...m2() });
    // Ya terminada, la pantalla compara el inventario con la contabilidad.
    anotar(`${caso}-abrir-terminada`, { filas, ...(await abrirMedido(imp)) });
    if (!conDeshacer) return;
    // Cuánto retiene la numeración cada grupo de productos: con más de 5 s hay que achicarlo.
    const { rows: [entidad] } = await e.sql.query('SELECT id FROM accounting_entities WHERE organization_id = $1 AND (store_id = $2 OR store_id IS NULL) AND is_active ORDER BY store_id NULLS LAST LIMIT 1', [t.organization_id, t.store_id]);
    let deshecho: Record<string, unknown> = {};
    const vuelta = await conEsperas(entidad.id, async () => { deshecho = await deshacer(imp); });
    anotar(`${caso}-deshacer`, { filas, ...deshecho, productos_vivos: await new Base(e, t).numero(`SELECT count(*) FROM products WHERE store_id = $1 AND state <> 'archived'`, [t.store_id]), existencias: await new Base(e, t).existencias(), ...vuelta });
  }
  fase('p10k', () => ciclo('P10K', n(10_000), true));
  fase('p50k', () => ciclo('P50K', n(50_000), true));
  fase('variantes', () => ciclo('VAR', n(10_000) & ~3, true, conVariantes, ((n(10_000) & ~3) / 4) * 3));
  // Comparar commits o tamaños de página: cargas cortas, siempre iguales.
  fase('ritmo', async () => {
    for (let i = 0; i < Number(process.env.U515_VECES ?? 3); i++) await ciclo(`RITMO${process.env.U515_ETIQUETA ?? ''}${i}`, n(400), false);
  });

  // Qué frena la carga: cuántas consultas hace por fila y cuánto suman dentro de Postgres.
  fase('consultas', async () => {
    const filas = n(400);
    const t = await crearTienda(e);
    const imp = await abrir(t, await productos(filas, 'CON'));
    await analizar(imp);
    await responder(imp, { column_movement: () => 'initial_stock' });
    const por = await conConsultas(filas, async () => {
      await imp.cargar({}, HORA);
      await new Base(e, t).asentados(filas, 60_000);
    });
    anotar('consultas', { filas, carga_s: seg(imp.tiempos.cargar), ...por });
  });

  // Lo mismo para el análisis de clientes, que con 50.000 pasó del objetivo.
  fase('consultas-clientes', async () => {
    const filas = n(5_000);
    const imp = await abrir(await crearTienda(e), await clientes(filas, 'CLC'));
    let analisis_s = 0;
    const por = await conConsultas(filas, async () => { analisis_s = await analizar(imp); });
    anotar('consultas-clientes', { filas, analisis_s, ms_por_fila: +((analisis_s * 1000) / filas).toFixed(1), ...por });
  });

  // «Continuar» tras un corte vuelve a probar el inventario pendiente desde la primera fila. Aquí otra operación lo tiene
  // todo ocupado (un candado sobre las capas de costo), que es lo más caro; después se suelta y se continúa otra vez.
  fase('retomar-inventario', async () => {
    const ocupadas = Number(process.env.U515_OCUPADAS ?? n(500));
    const t = await crearTienda(e);
    const base = new Base(e, t);
    const imp = await abrir(t, await productos(ocupadas + 2_000, 'RET'));
    await analizar(imp);
    await responder(imp, { column_movement: () => 'initial_stock' });
    /** Va hasta tener `hasta` productos y corta; responde lo que tardó en crear el primero nuevo. */
    const hastaTener = async (hasta: number): Promise<number> => {
      const antes = await base.productos();
      const inicio = performance.now();
      let primero = 0;
      for (;;) {
        const hay = await base.productos();
        if (!primero && hay > antes) primero = performance.now() - inicio;
        if (hay >= hasta) break;
        if (performance.now() - inicio > HORA) throw new Error('La carga no avanzó en una hora');
        await espera(250);
      }
      await imp.pedir('POST', '/cancel', {});
      await imp.asentar(HORA);
      return primero;
    };
    const candado = await e.sql.connect();
    let con_todo_ocupado = 0;
    const pendientes = (): Promise<number> =>
      base.numero(`SELECT count(*)::int AS n FROM import_staging_rows s JOIN import_runs r ON r.id = s.run_id WHERE r.public_id = $1 AND s.errors @> '[{"code":"stock_not_loaded"}]'`, [imp.id]);
    let esperaban = 0;
    try {
      await candado.query('BEGIN');
      await candado.query('LOCK TABLE inventory_cost_layers IN EXCLUSIVE MODE');
      const res = await imp.confirmar();
      if (res.status !== 200) throw new Error(`confirmar → ${res.status}`);
      await hastaTener(ocupadas);
      esperaban = await pendientes();
      await imp.exigir('POST', '/continue', { revision: imp.vista.revision });
      con_todo_ocupado = await hastaTener((await base.productos()) + 1);
    } finally {
      await candado.query('ROLLBACK');
      candado.release();
    }
    const quedaban = await pendientes();
    await imp.exigir('POST', '/continue', { revision: imp.vista.revision });
    const ya_libre = await hastaTener((await base.productos()) + 1);
    anotar('retomar-inventario', { esperaban, retomar_con_todo_ocupado_s: seg(con_todo_ocupado), s_por_cada_1000_ocupadas: Math.round(con_todo_ocupado / esperaban), quedaban, retomar_ya_libre_s: seg(ya_libre), s_por_cada_1000_libres: Math.round(ya_libre / quedaban), sin_inventario_al_final: await pendientes() });
  });

  /** Abrir la importación tres veces, y qué consultas pesan. */
  async function abrirMedido(imp: Importacion): Promise<Record<string, unknown>> {
    const veces_s: number[] = [];
    for (let i = 0; i < 3; i++) veces_s.push(seg((await imp.exigir('GET', '')).ms));
    const { por_fila_y_ms: _, ...consultas } = await conConsultas(1, () => imp.exigir('GET', ''));
    return { veces_s, ...consultas };
  }

  // Poner un valor a miles de filas, con la mitad de los productos repetidos: cada página de 500 los contaba todos.
  fase('accion-masiva', async () => {
    const filas = Number(process.env.U515_MASIVA ?? n(50_000));
    const imp = await abrir(await crearTienda(e), await libro('masiva.xlsx', 'Productos', ['Código', 'Nombre', 'Precio'], filas, (i) => [`MAS-${Math.ceil(i / 2)}`, `Artículo ${Math.ceil(i / 2)}`, 'sin precio']));
    const analisis_s = await analizar(imp);
    const tarjetas_s = await responder(imp, { duplicate: () => 'review' });
    const tabla = imp.tabla('products').table_id;
    const columnas = (await imp.exigir('GET', `/tables/${tabla}/columns`)).data.columns;
    const columna = columnas.find((c: any) => c.field === 'base_price')?.column;
    const primera = (await imp.exigir('GET', `/tables/${tabla}/rows?page=1&page_size=1&action=error`)).data;
    const motivo = primera.error_groups?.[0];
    const repetidos = await imp.exigir('GET', `/tables/${tabla}/rows?page=1&page_size=200&repeated=true`);
    const editar_s = await editarCelda(imp, 'products', 'name', 'Editado');
    await imp.ver();
    const res = await imp.exigir('PATCH', `/tables/${tabla}/rows/bulk`, { revision: imp.vista.revision, filter: { error_code: motivo.code, column: columna }, set: { column: columna, value: '1000' } });
    anotar('accion-masiva', { filas, analisis_s, tarjetas_s, repetidos: { total: repetidos.data.total, s: seg(repetidos.ms) }, editar_s, cambiadas: res.data.updated, masiva_s: seg(res.ms), tarjetas: (await imp.decisiones()).map((d) => [d.kind, d.status, d.details]) });
  });

  /** Lo que `trabajo` le pide a Postgres, según su registro: cuántas consultas por fila y cuánto suman. */
  async function conConsultas(filas: number, trabajo: () => Promise<unknown>): Promise<Record<string, unknown>> {
    const registrar = async (umbral: string): Promise<void> => {
      await e.sql.query(`ALTER SYSTEM SET log_min_duration_statement = ${umbral}`);
      await e.sql.query('SELECT pg_reload_conf()');
      await espera(500);
    };
    await registrar('0');
    const desde = new Date().toISOString();
    try {
      await trabajo();
    } finally {
      await registrar('-1');
    }
    const { stdout, stderr } = await promisify(execFile)('docker', ['logs', '--since', desde, PG], { maxBuffer: 1024 * MIB });
    const por = new Map<string, { n: number; ms: number }>();
    const total = { n: 0, ms: 0 };
    for (const [, ms, sql] of (stdout + stderr).matchAll(/duration: ([\d.]+) ms {2}(?:execute [^:]*|statement): ([^\n]*)/g)) {
      const clave = /"public"\."(\w+)"/.exec(sql)?.[1] ?? sql.trim().slice(0, 40);
      const cuenta = `${sql.trim().split(/\s/)[0]} ${clave}`;
      const x = por.get(cuenta) ?? { n: 0, ms: 0 };
      por.set(cuenta, { n: x.n + 1, ms: x.ms + Number(ms) });
      total.n++;
      total.ms += Number(ms);
    }
    const de = (orden: (x: { n: number; ms: number }) => number): unknown[] => [...por].sort((a, b) => orden(b[1]) - orden(a[1])).slice(0, 25).map(([k, v]) => [k, +(v.n / filas).toFixed(2), Math.round(v.ms)]);
    return { consultas_por_fila: +(total.n / filas).toFixed(1), postgres_s: seg(total.ms), por_fila_y_ms: de((x) => x.n), mas_lentas: de((x) => x.ms).slice(0, 8) };
  }

  // ── F3: un archivo de 100.000 que no cabe en una importación, de principio a fin ──

  fase('cadena', async () => {
    const t = await crearTienda(e);
    const base = new Base(e, t);
    const total = ESCALA < 1 ? 50_100 : 100_000; // menos de 50.000 no se divide
    const archivo = await productos(total, 'DIV');
    const imp = await abrir(t, archivo);
    const m = w.marcar();
    const inicio = performance.now();
    await imp.ver();
    // «Analizar» cuenta las filas y, si pasan de 50.000, lo dice en vez de analizar.
    const conteo = await imp.pedir('POST', '/analyze', { revision: imp.vista.revision });
    if (conteo.status < 300) await imp.asentar(HORA);
    const res = await imp.exigir('POST', '/split');
    await imp.asentar(HORA);
    const { rows: partes } = await e.sql.query('SELECT public_id, status, split_part, (SELECT count(*)::int FROM import_staging_rows s WHERE s.run_id = r.id) AS filas FROM import_runs r WHERE store_id = $1 ORDER BY split_part, id', [t.store_id]);
    anotar('dividir', { filas: total, archivo_mb: +(archivo.contenido.length / MIB).toFixed(1), conteo_s: seg(conteo.ms), conteo_http: [conteo.status, conteo.body?.error_code], peticion_dividir_s: seg(res.ms), total_s: seg(performance.now() - inicio), partes, ...m() });
    if (partes.length < 2 || partes.some((x: any) => x.status === 'failed')) throw new Error(`No quedó dividida: ${JSON.stringify(partes)}`);
    guardarCadena({ tienda: t, partes: partes.map((x: any) => ({ id: x.public_id, filas: x.filas, tramos_s: [] })), deshacer_s: 0 });
    await tramoDeCadena();
    // En el ensayo: la parte 1, «Continuar» esa misma parte y la parte 2.
    if (ESCALA < 1) for (let i = 0; i < 2; i++) await tramoDeCadena();
  });

  // «Importar» de la parte 2 con 50.000 filas: vuelve a revisarlas dentro de la petición (§12.1). Le basta
  // con que la parte 1 haya terminado, también si la cancelaron, así que no hay que cargarla completa.
  fase('parte-2', async () => {
    const t = await crearTienda(e);
    const imp = await abrir(t, await productos(ESCALA < 1 ? 50_100 : 100_000, 'DV2'));
    const m = w.marcar();
    await dividir(imp);
    const { rows } = await e.sql.query('SELECT public_id, split_part FROM import_runs WHERE store_id = $1 ORDER BY split_part', [t.store_id]);
    if (rows.length !== 2) throw new Error(`Se esperaban dos partes: ${JSON.stringify(rows)}`);
    const segunda = Object.assign(new Importacion(e, t), { id: rows[1].public_id });
    await segunda.asentar(HORA);
    const tarjetas_s = await responder(segunda, { column_movement: () => 'initial_stock' });
    await responder(imp, { column_movement: () => 'initial_stock' });
    const primera = await imp.confirmar();
    if (primera.status !== 200) throw new Error(`parte 1 → ${primera.status} ${JSON.stringify(primera.body).slice(0, 400)}`);
    await espera(3_000);
    await imp.pedir('POST', '/cancel', {});
    await imp.asentar(HORA);
    const res = await segunda.confirmar();
    // Un segundo clic no debería volver a revisarlas.
    const otra = res.status === 409 ? await segunda.confirmar() : null;
    if (otra && otra.status !== 200) throw new Error(`parte 2 → ${JSON.stringify(res.body).slice(0, 400)} y ${JSON.stringify(otra.body).slice(0, 400)}`);
    await espera(3_000);
    await segunda.pedir('POST', '/cancel', {});
    await segunda.asentar(HORA);
    const filas = await new Base(e, t).numero('SELECT count(*) FROM import_staging_rows s JOIN import_runs r ON r.id = s.run_id WHERE r.public_id = $1', [segunda.id]);
    anotar('parte-2-importar', { filas, estado_parte_1: imp.vista.status, tarjetas_s, importar_s: seg(res.ms), http: res.status, segundo_clic: otra && [otra.status, seg(otra.ms)], limite_proxy_s: 60, estado: segunda.vista.status, ...m() });
  });

  // «Analizar» cuenta las filas de un archivo de más de 5 MB dentro de la petición.
  fase('conteo', async () => {
    const archivo = await ancho(n(100_000), 'CNT', 40, 8);
    const imp = await abrir(await crearTienda(e), archivo);
    const veces: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      await imp.ver();
      const res = await imp.pedir('POST', '/analyze', { revision: imp.vista.revision });
      veces.push({ http: [res.status, res.body?.error_code], peticion_s: seg(res.ms) });
      if (res.status >= 300) continue;
      await imp.asentar(HORA);
      break;
    }
    anotar('conteo', { filas: n(100_000), archivo_mb: +(archivo.contenido.length / MIB).toFixed(1), subir_s: seg(imp.tiempos.subir), veces, limite_proxy_s: 60 });
  });

  // La carga y el deshacer completos van por tramos (`U515_TRAMO_MIN`), cada uno en su corrida: se corta
  // con «Cancelar» y sigue con «Continuar», para no ocupar la máquina varias horas seguidas.
  fase('cadena-seguir', tramoDeCadena);

  interface Cadena {
    tienda: Tienda;
    partes: { id: string; filas: number; tramos_s: number[] }[];
    deshacer_s: number;
  }

  function guardarCadena(c: Cadena): void {
    fs.writeFileSync(CADENA, JSON.stringify(c));
  }

  async function abrirCadena(): Promise<Cadena> {
    const c = JSON.parse(fs.readFileSync(CADENA, 'utf8')) as Cadena;
    const { data } = await e.llamar('POST', 'auth/login', { json: { email: c.tienda.dueno.email, password: CLAVE, store_slug: c.tienda.slug } });
    c.tienda.dueno.token = data.access_token ?? data.tokens.access_token;
    return c;
  }

  /** Un tramo de la parte 1 y, cuando la 1 está completa, una muestra de la 2. */
  async function tramoDeCadena(): Promise<void> {
    const c = await abrirCadena();
    const base = new Base(e, c.tienda);
    const abrirParte = async (i: number): Promise<Importacion> => {
      const imp = Object.assign(new Importacion(e, c.tienda), { id: c.partes[i].id });
      await imp.asentar(HORA);
      return imp;
    };
    let i = 0;
    let parte = await abrirParte(0);
    if (parte.vista.status === 'completed' || (ESCALA < 1 && c.partes[0].tramos_s.length > 1)) parte = await abrirParte((i = 1));
    const m = w.marcar();
    const antes = atascados.length;
    const nuevas = await base.productos();
    if (parte.vista.status !== 'partial') {
      const tarjetas_s = await responder(parte, { column_movement: () => 'initial_stock' });
      const res = await parte.confirmar();
      anotar(`parte-${i + 1}-confirmar`, { filas: c.partes[i].filas, tarjetas_s, http: res.status, confirmar_s: seg(res.ms), limite_proxy_s: 60, error: res.status === 200 ? undefined : JSON.stringify(res.body).slice(0, 400) });
      if (res.status !== 200) throw new Error('La parte no se pudo confirmar');
    } else {
      await parte.exigir('POST', '/continue', { revision: parte.vista.revision });
    }
    const inicio = performance.now();
    const hasta = ESCALA < 1 ? 5_000 : Number(i === 1 ? 3 : (process.env.U515_TRAMO_MIN ?? 180)) * 60_000;
    const avance: number[] = [];
    const reloj = setInterval(() => void base.productos().then((x) => avance.push(x - nuevas)), 5 * 60_000);
    const cortar = setTimeout(() => void parte.pedir('POST', '/cancel', {}), hasta);
    await parte.asentar(4 * HORA).finally(() => [clearInterval(reloj), clearTimeout(cortar)]);
    c.partes[i].tramos_s.push(seg(performance.now() - inicio));
    guardarCadena(c);
    const creados = await base.productos();
    if (creados === nuevas) throw new Error(`El tramo no cargó nada: ${parte.vista.status}`);
    anotar(`parte-${i + 1}-carga`, {
      filas: c.partes[i].filas, tramo: c.partes[i].tramos_s.length, tramos_s: c.partes[i].tramos_s, productos_del_tramo: creados - nuevas, productos_cada_5_min: avance,
      productos: creados, existencias: await base.existencias(), asientos: await base.asentados(creados, 120_000), ...(recuento(parte) as object), atascados: atascados.slice(antes), ...m(),
    });
  }

  // Se deshace en orden: primero la parte 2 (§12.1). Lo que no acabe en `U515_DESHACER_MIN` sigue en la corrida siguiente.
  fase('cadena-deshacer', async () => {
    const c = await abrirCadena();
    for (const i of [1, 0]) {
      if (!c.partes[i].tramos_s.length) continue; // no se cargó
      const parte = Object.assign(new Importacion(e, c.tienda), { id: c.partes[i].id });
      await parte.ver();
      if (parte.vista.status === 'reverted') continue;
      const m = w.marcar();
      const res = await deshacer(parte);
      c.deshacer_s += Number(res.deshacer_s);
      guardarCadena(c);
      anotar(`parte-${i + 1}-deshacer`, { ...res, acumulado_s: c.deshacer_s, existencias: await new Base(e, c.tienda).existencias(), ...m() });
      if (res.estado === 'running') return;
    }
  });

  // ── Tarjetas con 50.000 productos: «Cantidad» y bodega ──

  const tarjetas = (caso: string, archivo: (filas: number, prefijo: string) => Promise<Archivo>) => async () => {
    const t = await crearTienda(e, { bodegas: ['Principal', 'Norte'] });
    const imp = await abrir(t, await archivo(n(50_000), 'TAR'));
    const m = w.marcar();
    const analisis_s = await analizar(imp);
    const tarjetas_s = await responder(imp, { column_movement: () => 'initial_stock' });
    anotar(caso, { filas: n(50_000), analisis_s, tarjetas_s, abrir: await abrirMedido(imp), editar_s: await editarCelda(imp, 'products', 'name', 'Editado'), limite_proxy_s: 60, ...m() });
  };
  fase('tarjetas', tarjetas('tarjetas', productos));
  fase('tarjetas-variantes', tarjetas('tarjetas-variantes', conVariantes));

  // ── F4: clientes ──

  fase('clientes', async () => {
    const t = await crearTienda(e);
    const grande = await abrir(t, await clientes(n(50_000), 'CLG'));
    const m = w.marcar();
    const analisis_50k_s = await analizar(grande);
    await responder(grande);
    anotar('clientes-analisis', { filas: n(50_000), analisis_s: analisis_50k_s, abrir_s: seg((await grande.exigir('GET', '')).ms), ...m() });
  });

  /** Carga y deshace terceros nuevos; lo que no se cargó a ese tamaño va como `calculado`. */
  async function terceros(caso: string, filas: number, archivo: Archivo, module?: string): Promise<void> {
    const imp = await new Importacion(e, await crearTienda(e)).crear(module ? { module } : undefined);
    await imp.subir(archivo);
    const analisis_s = await analizar(imp);
    await responder(imp);
    const m = w.marcar();
    await imp.cargar({}, HORA);
    const porFila = imp.tiempos.cargar / filas;
    const minutos = (de: number): number => Math.round((porFila * de) / 60_000);
    anotar(`${caso}-carga`, { filas, analisis_s, carga_s: seg(imp.tiempos.cargar), ms_por_fila: Math.round(porFila), calculado_10k_min: minutos(10_000), calculado_50k_min: minutos(50_000), ...(recuento(imp) as object), ...m() });
    const m2 = w.marcar();
    anotar(`${caso}-deshacer`, { filas, ...(await deshacer(imp)), ...m2() });
  }
  fase('clientes-carga', async () => {
    const filas = Number(process.env.U515_CLIENTES ?? n(1_000));
    await terceros('clientes', filas, await clientes(filas, 'CLI'));
  });
  fase('proveedores-carga', async () => {
    const filas = Number(process.env.U515_PROVEEDORES ?? n(10_000));
    await terceros('proveedores', filas, await libro('proveedores.xlsx', 'Proveedores', ['Código', 'Nombre', 'NIT', 'Correo', 'Teléfono'], filas, (i) => [`PRV-${cod(i)}`, `Proveedor ${i}`, String(800_000_000 + i), `ventas${i}@proveedor.test`, `601${String(i).padStart(7, '0')}`]), 'suppliers');
  });

  // El análisis de 50.000 clientes tal como está y con las estadísticas de las filas al día: si la tabla ya es
  // grande, Postgres no sabe cuántas filas tiene una importación nueva y guarda cada página comparándolas todas.
  fase('clientes-estadisticas', async () => {
    for (const al_dia of [false, true]) {
      const imp = await abrir(await crearTienda(e), await clientes(n(50_000), al_dia ? 'CLY' : 'CLX'));
      const { rows: [tabla] } = await e.sql.query(`SELECT n_live_tup::int AS filas, n_mod_since_analyze::int AS cambiadas, greatest(last_analyze, last_autoanalyze) AS analizada FROM pg_stat_user_tables WHERE relname = 'import_staging_rows'`);
      let sigue = al_dia;
      const cuidar = (async () => {
        while (sigue) {
          await e.sql.query('ANALYZE import_staging_rows');
          await espera(3_000);
        }
      })();
      const m = w.marcar();
      const analisis_s = await analizar(imp).finally(() => (sigue = false));
      await cuidar;
      anotar('clientes-estadisticas', { filas: n(50_000), estadisticas_al_dia: al_dia, tabla_antes: tabla, analisis_s, estado: imp.vista.status, motivo: imp.vista.failure_code, limite_s: 180, ...m() });
    }
  });

  // ── F5: 50.000 líneas de saldos y la contabilidad que espera ──

  const REEMPLAZAR = { opening_exists: (d: any) => d.options.find((o: any) => /reempla/i.test(o.label)).value, opening_overlap: () => 'load_anyway', opening_double_count: () => 'load_anyway' };

  async function saldosDe(t: Tienda): Promise<{ activo: any; pasivo: any; lineas: number; preparar: (de?: Tienda) => Promise<Importacion> }> {
    const { rows: cuentas } = await e.sql.query(
      `SELECT DISTINCT ON (c.account_type) c.id, c.code, c.account_type FROM chart_of_accounts c WHERE c.organization_id = $1 AND c.accepts_entries AND c.is_active
         AND ((c.account_type = 'asset' AND c.name ILIKE '%clientes%') OR (c.account_type = 'liability' AND c.name ILIKE '%proveedores%')) ORDER BY c.account_type, c.code`, [t.organization_id]);
    const [activo, pasivo] = ['asset', 'liability'].map((tipo) => cuentas.find((c: any) => c.account_type === tipo));
    if (!activo || !pasivo) throw new Error('La tienda no tiene cuentas de cartera y proveedores');
    const lineas = (n(50_000) - 2) & ~1; // las dos filas de título cuentan en el tope
    const archivo = (): Promise<Archivo> => libro('saldos.xlsx', 'Saldos iniciales', ['Cuenta', 'Nombre de la cuenta', 'Débito', 'Crédito', 'NIT del tercero', 'Tercero'], lineas, (i) => [
      i % 2 ? activo.code : pasivo.code, i % 2 ? 'Clientes' : 'Proveedores', i % 2 ? 10_000 : 0, i % 2 ? 0 : 10_000, String(800_000_000 + i), `Tercero ${i}`,
    ], [['Saldos iniciales'], ['Fecha de corte: 30/11/2026']]);
    const preparar = async (de = t): Promise<Importacion> => {
      const imp = await new Importacion(e, de).crear({ module: 'opening_balances' });
      await imp.subir(await archivo());
      return imp;
    };
    return { activo, pasivo, lineas, preparar };
  }

  fase('saldos', async () => {
    const t = await crearTienda(e);
    const { activo, pasivo, lineas, preparar } = await saldosDe(t);
    const imp = await preparar();
    const m = w.marcar();
    const analisis_s = await analizar(imp);
    const tarjetas_s = await responder(imp, REEMPLAZAR);
    anotar('saldos-analisis', { lineas, analisis_s, tarjetas_s, estado: imp.vista.status, tablas: imp.vista.tables.map((x: any) => [x.target, x.counts]), ...m() });
    // Sin carga: lo que tardan y lo que chocan entre sí los asientos por su cuenta.
    for (const cajas of [1, 2]) anotar('saldos-sin-carga', await conAsientos('sin carga', t, activo.id, pasivo.id, () => espera(10_000), cajas));
    const primera = await conAsientos('saldos-carga', t, activo.id, pasivo.id, () => imp.cargar({}, HORA));
    anotar('saldos-carga', { lineas, carga_s: seg(imp.tiempos.cargar), ...(recuento(imp) as object), ...primera });
    const otra = await preparar();
    await analizar(otra);
    const cartas = await responder(otra, REEMPLAZAR);
    const segunda = await conAsientos('saldos-reemplazar', t, activo.id, pasivo.id, () => otra.cargar({}, HORA));
    anotar('saldos-reemplazar', { lineas, tarjetas_s: cartas, carga_s: seg(otra.tiempos.cargar), ...(recuento(otra) as object), ...segunda });
    anotar('saldos-deshacer', { lineas, ...(await deshacer(otra)) });
  });

  /** Mientras corre `trabajo`, alguien registra asientos en la misma contabilidad, uno tras otro, desde una o más cajas. */
  async function conAsientos(caso: string, t: Tienda, debito: number, credito: number, trabajo: () => Promise<unknown>, cajas = 1): Promise<Record<string, unknown>> {
    await e.llamar('POST', 'store/accounting/fiscal-periods', { token: t.dueno.token, json: { name: 'Diciembre 2026', start_date: '2026-12-01', end_date: '2026-12-31' } });
    const { rows } = await e.sql.query(`SELECT id FROM fiscal_periods WHERE organization_id = $1 AND status = 'open' AND start_date = '2026-12-01'`, [t.organization_id]);
    if (!rows[0]) throw new Error('No hay periodo abierto para los asientos concurrentes');
    const cuerpo = { fiscal_period_id: rows[0].id, entry_date: '2026-12-15', description: 'Venta concurrente', lines: [{ account_id: debito, debit_amount: 100, credit_amount: 0 }, { account_id: credito, debit_amount: 0, credit_amount: 100 }] };
    const ms: number[] = [];
    const rechazados_ms: number[] = [];
    const errores: string[] = [];
    const parar = w.marcar();
    let sigue = true;
    const enVuelo = new Set<number>();
    const medido = (): Record<string, unknown> => {
      const orden = [...ms].sort((a, b) => a - b);
      return { cajas, n: orden.length, p50_ms: orden[orden.length >> 1], max_ms: orden.at(-1), max_rechazado_ms: rechazados_ms.length ? Math.max(...rechazados_ms) : undefined, limite_ms: 2_000, errores: errores.slice(0, 5), n_errores: errores.length };
    };
    // Un asiento que seguía esperando cuando el worker murió también cuenta.
    aMedias = () => ({ mientras: caso, asientos_a_la_vez: { ...medido(), sin_respuesta_ms: [...enVuelo].map((desde) => Math.round(performance.now() - desde)) } });
    const caja = async (): Promise<void> => {
      while (sigue) {
        const desde = performance.now();
        enVuelo.add(desde);
        const res = await e.llamar('POST', 'store/accounting/journal-entries', { token: t.dueno.token, json: cuerpo }).finally(() => enVuelo.delete(desde));
        if (res.status < 300) ms.push(Math.round(res.ms));
        else rechazados_ms.push(Math.round(res.ms)), errores.push(`${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
        await espera(200);
      }
    };
    const abiertas = Array.from({ length: cajas }, caja);
    await trabajo().finally(() => (sigue = false));
    await Promise.all(abiertas);
    aMedias = undefined;
    return { mientras: caso, asientos_a_la_vez: medido(), ...parar() };
  }

  // Varias tiendas con los mismos libros (contabilidad por organización) cargan a la vez: el candado de la
  // carga es por tienda, así que ahí se encuentran en la numeración y en la apertura.
  fase('dos-cargas', async () => {
    const { rows: [org] } = await e.sql.query(
      `INSERT INTO organizations (name, slug, email, state, account_type, operating_scope, fiscal_scope, created_at, updated_at)
       VALUES ('Libros comunes', $1::text, $1::text || '@aceptacion.test', 'active', 'MULTI_STORE_ORG', 'ORGANIZATION', 'ORGANIZATION', now(), now()) RETURNING id`, [`comun-${randomBytes(6).toString('hex')}`]);
    // El plan de cuentas es de la organización: lo siembra la primera tienda y las demás ya lo encuentran.
    const [a, b, c, d] = [await crearTienda(e, { organization_id: org.id }), await crearTienda(e, { organization_id: org.id, sinCuentas: true }), await crearTienda(e, { organization_id: org.id, sinCuentas: true }), await crearTienda(e, { organization_id: org.id, sinCuentas: true })];
    const { rows: entidades } = await e.sql.query('SELECT id FROM accounting_entities WHERE organization_id = $1 AND is_active', [org.id]);
    if (entidades.length !== 1) throw new Error(`Se esperaba una sola entidad contable: ${JSON.stringify(entidades)}`);
    const entidad = entidades[0].id;
    const { lineas, preparar } = await saldosDe(a);

    // 1. Dos cargas de saldos de la misma entidad. Solo una puede quedar.
    const [deA, deB] = [await preparar(a), await preparar(b)];
    for (const imp of [deA, deB]) {
      await analizar(imp);
      await responder(imp, REEMPLAZAR);
    }
    const juntas = await conEsperas(entidad, () => Promise.all([deA, deB].map((x) => x.cargar({}, HORA))));
    anotar('dos-cargas-saldos', { lineas, cargas: [deA, deB].map(resumen), ...juntas });

    // 2. «Reemplazar» 50.000 saldos; a la vez otra tienda carga productos con existencias (con sus asientos)
    // y otra deshace los suyos (que también toma la numeración).
    const ganadora = deA.vista.status === 'completed' ? a : b;
    const filas = n(300);
    const deshacible = await abrir(c, await productos(filas, 'DCU'));
    const cargable = await abrir(d, await productos(filas, 'DCC'));
    for (const imp of [deshacible, cargable]) {
      await analizar(imp);
      // D17: con «Sí» los productos no llevan asiento, y ni cargarlos ni deshacerlos pediría la numeración.
      await responder(imp, { column_movement: () => 'initial_stock', opening_includes_subledgers: () => 'no' });
    }
    await deshacible.cargar({}, HORA);
    const conAsiento = async (de: Tienda): Promise<unknown> => {
      const asientos = await new Base(e, de).asentados(filas, 60_000);
      if (asientos.n !== filas) throw new Error(`Se esperaban ${filas} asientos en la tienda ${de.store_id}: ${JSON.stringify(asientos)}`);
      return asientos;
    };
    await conAsiento(c);
    // Después de cargar ese inventario: si aparece luego de analizar los saldos, la carga se frena para preguntar (§6.4).
    const otra = await preparar(ganadora);
    await analizar(otra);
    await responder(otra, REEMPLAZAR);
    let deshecho: Record<string, unknown> = {};
    const cruzadas = await conEsperas(entidad, () => Promise.all([
      otra.cargar({}, HORA),
      cargable.cargar({}, HORA),
      deshacer(deshacible).then((x) => (deshecho = x)),
    ]));
    anotar('dos-cargas-reemplazar', { lineas, productos: filas, reemplazar: resumen(otra), cargar_productos: resumen(cargable), avisos_inventario: await sinInventario(cargable), asientos: await conAsiento(d), deshacer_productos: deshecho, ...cruzadas });
    if (otra.vista.status !== 'completed') throw new Error(`«Reemplazar» no terminó: ${JSON.stringify(otra.vista.tables).slice(0, 600)}`);
  });

  // ── F5b: cartera de apertura, un documento y un asiento por fila (u5-37) ──

  fase('cartera', async () => {
    const t = await crearTienda(e);
    const filas = n(Number(process.env.U515_CARTERA ?? 10_000));
    const clientes_ = Math.max(1, Math.round(filas / 5));
    await e.sql.query(
      `WITH u AS (INSERT INTO users (username, email, password, first_name, last_name, document_number, organization_id, main_store_id, state, email_verified, created_at, updated_at)
         SELECT 'car-' || $2::int || '-' || i, 'car' || i || '@s' || $2::int || '.test', 'x', 'Cliente', 'C ' || i, (1030000000 + i)::text, $1::int, $2::int, 'active', true, now(), now() FROM generate_series(1, $3::int) i RETURNING id),
       s AS (INSERT INTO store_users (store_id, user_id) SELECT $2::int, id FROM u)
       INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM u, roles r WHERE r.name = 'customer' AND r.organization_id IS NULL`,
      [t.organization_id, t.store_id, clientes_],
    );
    const { rows: [entidad] } = await e.sql.query('SELECT id FROM accounting_entities WHERE organization_id = $1 AND (store_id = $2 OR store_id IS NULL) AND is_active ORDER BY store_id NULLS LAST LIMIT 1', [t.organization_id, t.store_id]);
    // Con un flujo activo (el caso más lento) la contabilidad avisa de cada asiento al numerarlo.
    await e.sql.query(
      `WITH f AS (INSERT INTO workflow_definitions (organization_id, store_id, key, name, status, created_by_user_id, updated_at) VALUES ($1, $2, 'cartera', 'Cartera', 'active', $3, now()) RETURNING id),
       v AS (INSERT INTO workflow_versions (store_id, definition_id, version, schema_version, definition, definition_hash, published_by_user_id) SELECT $2, id, 1, 'vendix.workflow/v1', '{}', repeat('0', 64), $3 FROM f RETURNING id)
       SELECT id FROM v`, [t.organization_id, t.store_id, t.dueno.id]);
    await e.sql.query('UPDATE workflow_definitions d SET published_version_id = v.id FROM workflow_versions v WHERE v.definition_id = d.id AND d.store_id = $1', [t.store_id]);
    const imp = await new Importacion(e, t).crear({ module: 'receivables_opening' });
    await imp.subir(await libro('cartera.xlsx', 'Cartera', ['Documento', 'NIT cliente', 'Cliente', 'Fecha de emisión', 'Fecha de vencimiento', 'Saldo pendiente'], filas, (i) => [
      `FV-${cod(i)}`, String(1_030_000_000 + 1 + (i % clientes_)), `Cliente C ${1 + (i % clientes_)}`, '15/11/2026', '30/01/2027', 10_000 + i,
    ], [['Cartera por cobrar'], ['Fecha de corte: 30/11/2026']]));
    const analisis_s = await analizar(imp);
    const tarjetas_s = await responder(imp, { target: () => 'receivables_opening' });
    if (imp.tabla('receivables_opening').counts?.error) throw new Error(`La cartera no quedó lista: ${JSON.stringify(imp.vista.tables)}`);
    /** Documentos sin un asiento publicado por su valor, y al revés: siempre 0. */
    const sueltos = async (): Promise<unknown> => (await e.sql.query(
      `SELECT count(*)::int AS documentos, count(*) FILTER (WHERE d.status = 'cancelled')::int AS cancelados,
         count(*) FILTER (WHERE a.id IS NULL)::int AS sin_asiento, count(*) FILTER (WHERE a.total_debit <> d.original_amount OR a.total_debit <> a.total_credit)::int AS descuadrados,
         count(*) FILTER (WHERE (d.status = 'cancelled') <> (a.status = 'voided'))::int AS a_medias
       FROM accounts_receivable d LEFT JOIN accounting_entries a ON a.source_type = 'import_opening_receivable' AND a.source_id = d.id AND a.organization_id = d.organization_id
       WHERE d.store_id = $1`, [t.store_id])).rows[0];
    const numeros = async (): Promise<unknown> => (await e.sql.query(
      `SELECT count(*)::int AS asientos, count(DISTINCT entry_number)::int AS numeros, max(split_part(entry_number, '-', 3)::int) AS ultimo FROM accounting_entries WHERE accounting_entity_id = $1`, [entidad.id])).rows[0];
    const carga = await conEsperas(entidad.id, () => imp.cargar({}, HORA));
    const avisos_flujo = (await e.sql.query(`SELECT count(*)::int AS n FROM workflow_outbox WHERE store_id = $1 AND payload ->> 'event' = 'journal_entry.posted'`, [t.store_id])).rows[0].n;
    anotar('cartera-carga', { documentos: filas, avisos_flujo, clientes: clientes_, analisis_s, tarjetas_s, carga_s: seg(imp.tiempos.cargar), limite_s: 600, ...(recuento(imp) as object), revision: await sueltos(), numeracion: await numeros(), ...carga });
    let deshecho: Record<string, unknown> = {};
    const vuelta = await conEsperas(entidad.id, async () => { deshecho = await deshacer(imp); });
    anotar('cartera-deshacer', { documentos: filas, ...deshecho, revision: await sueltos(), numeracion: await numeros(), ...vuelta });
  });

  const resumen = (imp: Importacion): Record<string, unknown> => ({ tienda: imp.tienda.store_id, carga_s: seg(imp.tiempos.cargar), estado: imp.vista.status, motivo: imp.vista.error_detail?.reason, creadas: imp.vista.tally?.total?.outcomes?.created, con_error: imp.vista.tally?.total?.outcomes?.error });

  /**
   * Mientras corre `trabajo`, cuánto espera cada sesión por un candado, según Postgres (`pg_locks.waitstart`),
   * y cuánto tiempo seguido tiene una sola transacción la numeración, la espere alguien o no.
   */
  async function conEsperas(entidad: number, trabajo: () => Promise<unknown>): Promise<Record<string, unknown>> {
    const vistas = new Map<string, { candado: string; ms: number; consulta: string }>();
    let tomada = new Map<string, number>();
    let retenida = { ms: 0, quien: '', consulta: '' };
    let muestras = 0;
    let sigue = true;
    const mirar = async (): Promise<void> => {
      while (sigue) {
        const { rows } = await e.sql.query(
          `SELECT l.pid, l.waitstart::text AS desde, l.locktype, extract(epoch FROM clock_timestamp() - l.waitstart) * 1000 AS ms, left(regexp_replace(a.query, '\\s+', ' ', 'g'), 90) AS consulta,
                  CASE WHEN l.locktype = 'advisory' THEN CASE (l.classid::bigint << 32) | l.objid::bigint WHEN hashtext('je-number:' || $1::text)::bigint THEN 'numeracion' WHEN hashtext('je-opening:' || $1::text)::bigint THEN 'apertura' ELSE 'otro_aviso' END ELSE l.locktype END AS candado
           FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND l.waitstart IS NOT NULL`, [String(entidad)]);
        const { rows: duenas } = await e.sql.query(
          `SELECT l.pid || ' ' || l.virtualtransaction AS quien, left(regexp_replace(a.query, '\\s+', ' ', 'g'), 90) AS consulta FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
           WHERE l.granted AND l.locktype = 'advisory' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND (l.classid::bigint << 32) | l.objid::bigint = hashtext('je-number:' || $1::text)::bigint`, [String(entidad)]);
        const ahora = performance.now();
        // Solo cuenta mientras siga en muestras seguidas.
        tomada = new Map(duenas.map(({ quien }): [string, number] => [quien, tomada.get(quien) ?? ahora]));
        for (const { quien, consulta } of duenas) {
          const ms = Math.round(ahora - tomada.get(quien)!);
          if (ms > retenida.ms) retenida = { ms, quien, consulta };
        }
        muestras++;
        for (const x of rows) vistas.set(`${x.pid} ${x.desde}`, { candado: x.candado, ms: Math.round(Number(x.ms)), consulta: x.consulta });
        await espera(50);
      }
    };
    const parar = w.marcar();
    const inicio = performance.now();
    const mirando = mirar();
    await trabajo().finally(() => (sigue = false));
    await mirando;
    const de = (candado: string): { n: number; max_ms: number } => {
      const ms = [...vistas.values()].filter((x) => x.candado === candado).map((x) => x.ms);
      return { n: ms.length, max_ms: Math.max(0, ...ms) };
    };
    const candados = Object.fromEntries([...new Set(['numeracion', 'apertura', ...[...vistas.values()].map((x) => x.candado)])].map((k) => [k, de(k)]));
    const numeracion_tomada_ms = retenida.ms;
    return { total_s: seg(performance.now() - inicio), esperas: candados, numeracion_tomada_ms, retenida, mas_largas: [...vistas.values()].sort((x, y) => y.ms - x.ms).slice(0, 5), limite_ms: 5_000, // El objetivo es el de la numeración. La apertura se dice aparte: dos cargas de saldos de la misma entidad van una detrás de otra.
      cumple: { numeracion: Math.max(de('numeracion').max_ms, numeracion_tomada_ms) <= 5_000, apertura: de('apertura').max_ms <= 5_000, espera_apertura_ms: de('apertura').max_ms },
      muestras, ...parar() };
  }

  // ── F6: el peor escenario único ──

  fase('peor', async () => {
    // Sin una parte se sabe cuánta memoria pone: `lector`, `cargas` e `ia` (con el escáner de RUT).
    const partes = (process.env.U515_PEOR ?? 'lector,cargas,ia').split(',');
    const cuantas = (parte: string, total: number): number => (partes.includes(parte) ? total : 0);
    modelo.maximo = 0;
    const cargas: Importacion[] = [];
    for (let i = 0; i < cuantas('cargas', 4); i++) {
      const imp = await abrir(await crearTienda(e), await productos(n(3_000), `PC${i}`));
      await analizar(imp);
      await responder(imp, { column_movement: () => 'initial_stock' });
      cargas.push(imp);
    }
    const pdf = { nombre: 'escaneado.pdf', contenido: await escaneado(50, 1.11 * MIB) };
    const lectores: Importacion[] = [];
    for (let i = 0; i < cuantas('ia', 3); i++) {
      const suya = await crearTienda(e);
      // El escáner de RUT solo lee si el plan de la tienda incluye la IA en segundo plano.
      await e.sql.query(`UPDATE store_subscriptions SET plan_id = p.id, paid_plan_id = p.id FROM (SELECT id FROM subscription_plans WHERE ai_feature_flags->'async_queue'->>'enabled' = 'true' ORDER BY id DESC LIMIT 1) p WHERE store_id = $1`, [suya.store_id]);
      const imp = await abrir(suya, { ...pdf, contenido: Buffer.concat([pdf.contenido, Buffer.from(`\n%${i}`)]) });
      await analizar(imp);
      lectores.push(imp);
    }
    const hojas: Importacion[] = [];
    if (cuantas('lector', 1)) hojas.push(await abrir(await crearTienda(e), await ancho(n(Number(process.env.U515_ANCHO ?? 100_000)), 'PEOR', 40, 8)));
    for (let i = 0; i < cuantas('lector', 3); i++) hojas.push(await abrir(await crearTienda(e), await productos(n(50_000), `PH${i}`)));
    // El escáner de RUT lee con IA hasta 10 páginas y 15 MiB. El S3 simulado no recibe subidas por partes: aquí va en una sola.
    const rut = await escaneado(10, 1.6 * MIB);
    S3Service.prototype.uploadFile = async function (this: S3Service, cuerpo, clave, tipo) {
      await this.putObjectEncrypted(clave, cuerpo, tipo);
      return clave;
    };
    const inicio = performance.now();
    const parar = w.marcar();
    const antes = atascados.length;
    const t = lectores[0]?.tienda;
    const escaneos = await Promise.all(lectores.map(() => RequestContextService.runIsolated(
      { organization_id: t.organization_id, store_id: t.store_id, user_id: t.dueno.id, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: [] } as any,
      () => e.servicio(AiScanJobService).enqueue('rut', [{ buffer: rut, originalName: 'rut.pdf', mimeType: 'application/pdf' } as any]),
    )));
    const fines: Record<string, unknown> = {};
    const cronometrar = async (nombre: string, imp: Importacion, fn: () => Promise<unknown>): Promise<void> => {
      await fn().then(() => (fines[nombre] = [seg(performance.now() - inicio), imp.vista.status, imp.vista.error_detail?.reason]), (x) => (fines[nombre] = String(x).slice(0, 300)));
    };
    await Promise.all([
      // El de 100.000 no cabe en una importación: se cuenta y se parte, que es leerlo dos veces.
      ...hojas.map((h, i) => cronometrar(`analisis_${i}`, h, () => (i === 0 && ESCALA === 1 ? dividir(h) : analizar(h)))),
      ...lectores.map((l, i) => cronometrar(`ia_${i}`, l, () => leerConIa(l))),
      ...cargas.map((c, i) => cronometrar(`carga_${i}`, c, () => c.cargar({}, HORA))),
    ]);
    anotar('peor', { partes, pdf_mb: Math.round(pdf.contenido.length / MIB), escaneos: await estadoEscaneos(escaneos.map((x) => x.job_id)), rut_mb: Math.round(rut.length / MIB), total_s: seg(performance.now() - inicio), fines, recuento_cargas: cargas.map(recuento), avisos_inventario: await sinInventario(...cargas), atascados: atascados.slice(antes), ia: { llamadas: modelo.llamadas, a_la_vez: modelo.maximo, latencia_s: modelo.latencia_ms / 1000 }, ...parar() });
    const fallidos = Object.entries(fines).filter(([, x]) => typeof x === 'string');
    if (fallidos.length) throw new Error(`El escenario no corrió completo: ${JSON.stringify(fallidos)}`);
  });

  async function estadoEscaneos(ids: string[]): Promise<string[]> {
    const cola = (e.servicio(AiScanJobService) as unknown as { queue: Queue }).queue;
    return Promise.all(ids.map(async (id) => {
      const job = await cola.getJob(id);
      return `${await job?.getState()}${job?.failedReason ? `: ${job.failedReason}` : ''}`;
    }));
  }

  async function dividir(imp: Importacion): Promise<void> {
    await imp.ver();
    const conteo = await imp.pedir('POST', '/analyze', { revision: imp.vista.revision });
    if (conteo.status < 300) await imp.asentar(HORA);
    await imp.exigir('POST', '/split');
    await imp.asentar(HORA);
  }

  // El libro mayor, solo: cuánto del peor escenario es suyo.
  fase('dividir-ancho', async () => {
    const imp = await abrir(await crearTienda(e), await ancho(100_000, 'SOLO', 40, 8));
    const parar = w.marcar();
    const inicio = performance.now();
    await dividir(imp);
    anotar('dividir-ancho', { filas: 100_000, columnas: 40, total_s: seg(performance.now() - inicio), estado: [imp.vista.status, imp.vista.error_detail?.reason], ...parar() });
  });

  /** Elige el módulo de las tablas que quedaron sin él, como la persona: la respuesta de una vale para las demás de su documento. */
  async function elegirModulo(imp: Importacion, target_key: string, movement: string): Promise<number[]> {
    const ms: number[] = [];
    const hechas = new Set<string>();
    for (;;) {
      await imp.ver();
      const tabla = imp.vista.tables.find((x: any) => !x.target && !hechas.has(x.table_id));
      if (!tabla) return ms;
      hechas.add(tabla.table_id);
      ms.push((await imp.exigir('PATCH', `/tables/${tabla.table_id}/target`, { revision: imp.vista.revision, target_key, movement })).ms);
    }
  }

  async function leerConIa(imp: Importacion): Promise<void> {
    await imp.ver();
    await imp.exigir('POST', '/ai-read', { mode: 'all', revision: imp.vista.revision });
    await imp.asentar(HORA);
  }

  // ── F7: PDF ──

  /** Las páginas dibujadas (`…/pages/<archivo>-<n>.jpg`) que la importación dejó guardadas. */
  const miniaturas = async (imp: Importacion): Promise<number> => (await e.s3.control()).keys.filter((k) => k.includes(`/${imp.id}/pages/`) && k.endsWith('.jpg')).length;

  fase('pdf', async () => {
    const quinientas = await abrir(await crearTienda(e), { nombre: 'quinientas.pdf', contenido: await escaneado(500, 98 * 1024) });
    const m = w.marcar();
    anotar('pdf-e1-500', { paginas: 500, mb: Math.round((await e.sql.query('SELECT size_bytes FROM import_sources s JOIN import_runs r ON r.id = s.run_id WHERE r.public_id = $1', [quinientas.id])).rows[0].size_bytes / MIB), analisis_s: await analizar(quinientas), estado: [quinientas.vista.status, quinientas.vista.needs_input_reason], miniaturas_antes_de_aceptar: await miniaturas(quinientas), ...m() });
  });

  // El modelo es simulado: esto NO dice cuánto tarda leer 50 páginas, solo cuánto pone Vendix. Las tablas
  // que quedan sin módulo no guardan filas, así que después se elige y se cuenta también guardarlas.
  fase('pdf-ia', async () => {
    const cincuenta = await abrir(await crearTienda(e), { nombre: 'cincuenta.pdf', contenido: await escaneado(50, 300 * 1024) });
    await analizar(cincuenta);
    const llamadas = modelo.llamadas;
    const m2 = w.marcar();
    const inicio = performance.now();
    await leerConIa(cincuenta);
    const total = performance.now() - inicio;
    const lotes = modelo.llamadas - llamadas;
    const sinModulo = cincuenta.vista.tables.filter((x: any) => !x.target);
    const elegir = await elegirModulo(cincuenta, 'products', 'create');
    anotar('pdf-ia-50', { paginas: 50, lotes, modelo: 'simulado', tiempo_con_modelo_real: 'no medido', latencia_simulada_s: modelo.latencia_ms / 1000, total_simulado_s: seg(total), propio_leer_s: seg(total - lotes * modelo.latencia_ms), propio_elegir_modulo_s: seg(elegir.reduce((a, x) => a + x, 0)), elegir_mas_lento_s: seg(Math.max(0, ...elegir)), estado: [cincuenta.vista.status, cincuenta.vista.needs_input_reason], miniaturas_despues_de_leer: await miniaturas(cincuenta), tablas: cincuenta.vista.tables.length, sin_modulo: sinModulo.length,
      filas: Number((await e.sql.query('SELECT count(*) FROM import_staging_rows s JOIN import_runs r ON r.id = s.run_id WHERE r.public_id = $1', [cincuenta.id])).rows[0].count), ...m2() });
  });

  // ── F8: una factura de compra de 300 líneas ──

  const ENCABEZADO: [string, string][] = [['Proveedor', 'Distribuidora Factura SAS'], ['NIT del proveedor', '800123456'], ['Factura N.º', 'FV-300'], ['Fecha de la factura', '10/12/2026']];
  const lineaFactura = (i: number): (string | number)[] => [`FAC-${cod(i)}`, `Artículo FAC ${i}`, 3, 2_000, 19];
  const COLUMNAS_FACTURA = ['SKU', 'Producto', 'Cantidad', 'Costo unitario', 'IVA (%)'];
  const COMPRA = { movement: () => 'purchase', target: () => 'purchase_orders' };

  /** Una tienda con los 300 productos y el proveedor de la factura. */
  async function tiendaConFactura(): Promise<Tienda> {
    const t = await crearTienda(e);
    const p = await abrir(t, await productos(300, 'FAC', false));
    await analizar(p);
    await responder(p);
    await p.cargar({}, HORA);
    await e.sql.query(`INSERT INTO suppliers (organization_id, store_id, name, code, tax_id, state, created_at, updated_at) VALUES ($1, $2, 'Distribuidora Factura SAS', 'DFAC', '800123456', 'active', now(), now())`, [t.organization_id, t.store_id]);
    return t;
  }

  const ordenes = (t: Tienda): Promise<number> => new Base(e, t).numero('SELECT count(*) FROM purchase_orders WHERE supplier_id IN (SELECT id FROM suppliers WHERE store_id = $1)', [t.store_id]);

  async function facturaEnExcel(t: Tienda): Promise<Importacion> {
    const imp = await new Importacion(e, t).crear({ module: 'purchase_orders' });
    await imp.subir(await libro('factura.xlsx', 'Factura', [...ENCABEZADO.map(([k]) => k), ...COLUMNAS_FACTURA], 300, (i) => [...ENCABEZADO.map(([, v]) => v), ...lineaFactura(i)]));
    return imp;
  }

  fase('factura', async () => {
    const t = await tiendaConFactura();
    const imp = await facturaEnExcel(t);
    const analisis_s = await analizar(imp);
    const tablas = imp.vista.tables.map((x: any) => x.target);
    const tarjetas_s = await responder(imp, COMPRA);
    const m = w.marcar();
    await imp.cargar({}, HORA);
    anotar('factura', { lineas: 300, tablas, analisis_s, tarjetas_s, carga_s: seg(imp.tiempos.cargar), ordenes: await ordenes(t), ...(recuento(imp) as object), ...m() });
  });

  // Cada página de una factura vuelve a revisar las demás: la misma de 300 líneas en 1, 5 y 10 páginas.
  fase('factura-paginas', async () => {
    const [latencia, filas] = [modelo.latencia_ms, modelo.filas];
    modelo.latencia_ms = 300;
    try {
      for (const paginas of [1, 5, 10, 50]) {
        const t = await tiendaConFactura();
        modelo.filas = 300 / paginas;
        modelo.facturar({ encabezado: ENCABEZADO, columnas: COLUMNAS_FACTURA, linea: lineaFactura });
        const imp = await new Importacion(e, t).crear({ module: 'purchase_orders' });
        await imp.subir({ nombre: 'factura.pdf', contenido: await escaneado(paginas, 150 * 1024) });
        await analizar(imp);
        const llamadas = modelo.llamadas;
        const m = w.marcar();
        const inicio = performance.now();
        await leerConIa(imp);
        const leer_s = seg(performance.now() - inicio);
        const lotes = modelo.llamadas - llamadas;
        const lectura = m();
        // Nadie elige el módulo a mano: cada página llega como compra, o una sola tarjeta lo pregunta para todas (u4-09).
        const sin_modulo = imp.vista.tables.filter((x: any) => !x.target).length;
        const preguntas = (await imp.decisiones()).filter((d: any) => d.kind === 'target' && d.status === 'open').length;
        if (preguntas > 1 || (sin_modulo > 0 && preguntas === 0)) throw new Error(`factura-paginas: ${sin_modulo} páginas sin módulo y ${preguntas} tarjetas`);
        const tarjetas_s = await responder(imp, COMPRA);
        const tablas = imp.vista.tables.filter((x: any) => x.target === 'purchase_orders').length;
        const editar_s = await editarCelda(imp, 'purchase_orders', 'quantity', '4');
        const m2 = w.marcar();
        await imp.cargar({ ai_review_ack: true }, HORA);
        const carga = m2();
        anotar('factura-paginas', { paginas, lineas: 300, tablas, lotes, espera_del_modelo_s: (lotes * modelo.latencia_ms) / 1000, leer_s, memoria_leer: lectura.memoria_mib, sin_modulo, preguntas, tarjetas_s, editar_s, carga_s: seg(imp.tiempos.cargar), ordenes: await ordenes(t), ...(recuento(imp) as object), ...carga });
      }
    } finally {
      modelo.facturar(null);
      Object.assign(modelo, { latencia_ms: latencia, filas });
    }
  });

  // La orden lee su contexto fiscal por OTRA conexión con la transacción abierta: una factura sola y luego
  // cuatro a la vez, que son las que carga el worker.
  fase('facturas-a-la-vez', async () => {
    for (const cuantas of [1, 4]) {
      const listas: Importacion[] = [];
      for (let i = 0; i < cuantas; i++) {
        const imp = await facturaEnExcel(await tiendaConFactura());
        await analizar(imp);
        await responder(imp, COMPRA);
        listas.push(imp);
      }
      const m = w.marcar();
      let [conexiones, en_transaccion, sigue] = [0, 0, true];
      const mirando = (async () => {
        while (sigue) {
          const { rows: [x] } = await e.sql.query(`SELECT count(*)::int AS todas, count(*) FILTER (WHERE xact_start IS NOT NULL)::int AS tx FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`);
          [conexiones, en_transaccion] = [Math.max(conexiones, x.todas), Math.max(en_transaccion, x.tx)];
          await espera(20);
        }
      })();
      await Promise.all(listas.map((x) => x.cargar({}, HORA))).finally(() => (sigue = false));
      await mirando;
      anotar('facturas-a-la-vez', { facturas: cuantas, lineas: 300, cargas_s: listas.map((x) => seg(x.tiempos.cargar)), ordenes: await Promise.all(listas.map((x) => ordenes(x.tienda))), conexiones_max: conexiones, en_transaccion_max: en_transaccion, ...m() });
    }
  });

  // ── F9: lista de segmentos ──

  fase('segmentos', async () => {
    const t = await crearTienda(e);
    const filas = Number(process.env.U515_SEGMENTOS ?? n(10_000));
    await e.sql.query(
      `WITH u AS (INSERT INTO users (username, email, password, first_name, last_name, document_number, organization_id, main_store_id, state, email_verified, created_at, updated_at)
         SELECT 'seg-' || $2::int || '-' || i, 'seg' || i || '@s' || $2::int || '.test', 'x', 'Cliente', 'S ' || i, (1020000000 + i)::text, $1::int, $2::int, 'active', true, now(), now() FROM generate_series(1, $3::int) i RETURNING id),
       s AS (INSERT INTO store_users (store_id, user_id) SELECT $2::int, id FROM u)
       INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM u, roles r WHERE r.name = 'customer' AND r.organization_id IS NULL`,
      [t.organization_id, t.store_id, filas],
    );
    await e.sql.query(`INSERT INTO crm_segments (store_id, name, filter, is_dynamic) VALUES ($1, 'Mayoristas', '{"op":"and","rules":[]}', false)`, [t.store_id]);
    const imp = await new Importacion(e, t).crear({ module: 'crm_segment_members' });
    await imp.subir(await libro('segmentos.xlsx', 'Segmentos', ['Documento', 'Correo', 'Segmento', 'Nombre del cliente'], filas, (i) => [String(1_020_000_000 + i), `seg${i}@s${t.store_id}.test`, 'Mayoristas', `Cliente S ${i}`]));
    const m = w.marcar();
    const analisis_s = await analizar(imp);
    const tarjetas_s = await responder(imp);
    const editar_s = await editarCelda(imp, 'crm_segment_members', 'email', `seg1@s${t.store_id}.test`);
    await imp.cargar({}, HORA);
    anotar('segmentos', { filas, analisis_s, tarjetas_s, editar_s, carga_s: seg(imp.tiempos.cargar), ...(recuento(imp) as object), ...m() });
    const m2 = w.marcar();
    anotar('segmentos-deshacer', { filas, ...(await deshacer(imp)), ...m2() });
  });

  // ── F10: huella de 10 archivos de 5 MB, subidos a la vez ──

  fase('huella', async () => {
    const t = await crearTienda(e);
    const archivos: Archivo[] = [];
    const hacer = (i: number, filas: number): Promise<Archivo> =>
      libro(`h${i}.xlsx`, 'Productos', ['Código', 'Nombre', 'Precio', 'Nota'], filas, (f) => [`H${i}-${f}`, `Artículo ${f}`, f, randomBytes(60).toString('base64')]);
    for (let i = 0; i < 10; i++) {
      const muestra = (await hacer(i, 5_000)).contenido.length / 5_000;
      const a = await hacer(i, Math.floor((4.85 * MIB) / muestra));
      archivos.push(a);
    }
    global.gc?.();
    const antes = process.memoryUsage.rss() / MIB;
    let pico = antes;
    const reloj = setInterval(() => (pico = Math.max(pico, process.memoryUsage.rss() / MIB)), 50);
    const solo = await new Importacion(e, t).crear();
    await solo.subirPequeno(archivos[0]);
    const uno = await medirSubida(await crearTienda(e), [archivos[1]]);
    const diez = await medirSubida(await crearTienda(e), archivos);
    clearInterval(reloj);
    anotar('huella', { mb: archivos.map((a) => +(a.contenido.length / MIB).toFixed(1)), uno_s: uno, diez_a_la_vez_s: diez, rss_api_mib: { antes: Math.round(antes), pico: Math.round(pico) } });
  });

  async function medirSubida(t: Tienda, archivos: Archivo[]): Promise<number[]> {
    const imp = await new Importacion(e, t).crear();
    const inicio = performance.now();
    return Promise.all(archivos.map(async (a) => {
      await imp.subirPequeno(a);
      return seg(performance.now() - inicio);
    }));
  }
});
