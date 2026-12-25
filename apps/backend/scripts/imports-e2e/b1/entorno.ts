/* eslint-disable @typescript-eslint/no-explicit-any */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Pool } from 'pg';
import { assertDisposableDatabase } from 'src/testing/destructive-e2e.guard';

/**
 * Entorno de la aceptación de B1 (u6-qa1, ODD §18.4).
 *
 * Levanta DENTRO del spec el `main.ts` real: los mismos guards, pipes, filtros,
 * colas BullMQ y procesadores de producción, con el rol `all`. Alrededor hay
 * solo piezas desechables: Postgres, Redis y un S3 simulado que habla el
 * protocolo de AWS (el `S3Service` y las URL prefirmadas son los reales).
 *
 * Lo único distinto de producción: los `@Cron` se desmontan y cada caso llama
 * el suyo a mano, para que el resultado no dependa del reloj.
 */

export const CLAVE = 'Aceptacion-B1-2026';
const BACKEND = path.resolve(__dirname, '../../..');

export interface Respuesta<T = any> {
  status: number;
  body: T;
  /** `data` del sobre de Vendix. */
  data: any;
  ms: number;
  raw: Buffer;
  headers: Headers;
}

export interface Registro {
  nivel: string;
  texto: string;
}

export interface EntornoB1 {
  app: INestApplication;
  url: string;
  /** Conexión propia del spec: la base se comprueba con SQL, no con el código que se prueba. */
  sql: Pool;
  /** Todo lo que la app escribió en su registro con nivel `warn` o mayor. */
  registros: Registro[];
  s3: S3Simulado;
  llamar: (metodo: string, ruta: string, opciones?: OpcionesLlamada) => Promise<Respuesta>;
  servicio: <T>(clase: abstract new (...args: any[]) => T) => T;
  /**
   * DEFECTO D1 (INFORME.md): `POST store/imports` encola un análisis antes de que
   * haya archivos, y el worker marca la importación como fallida. Con `true`
   * (lo normal aquí) ese trabajo vacío no se encola, para poder probar lo demás;
   * C00 lo pone en `false` y muestra lo que hace el producto.
   */
  sinAnalisisVacio: boolean;
  cerrar: () => Promise<void>;
}

export interface OpcionesLlamada {
  token?: string;
  json?: unknown;
  form?: FormData;
  timeoutMs?: number;
}

export interface S3Simulado {
  url: string;
  control: (cambio?: Record<string, unknown>) => Promise<{ calls: Record<string, number>; keys: string[] }>;
  cerrar: () => void;
}

export async function levantarS3(): Promise<S3Simulado> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b1-s3-'));
  const child: ChildProcess = spawn(process.execPath, [path.join(__dirname, 's3-simulado.mjs'), dir], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`El S3 simulado terminó con ${code}`)));
    child.stdout!.once('data', (line: Buffer) => resolve(JSON.parse(line.toString('utf8')).port));
  });
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    control: async (cambio) =>
      (await fetch(`${url}/__control`, cambio ? { method: 'POST', body: JSON.stringify(cambio) } : undefined)).json() as any,
    cerrar: () => {
      child.removeAllListeners('exit');
      child.stdin!.end();
      child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Variables del proceso. `ConfigModule` completa las que falten desde
 * `apps/backend/.env`, que apunta a la base y a las cuentas de desarrollo: por
 * eso toda clave de ese archivo que no se fije aquí queda vacía.
 */
function fijarVariables(s3: S3Simulado): void {
  const fijas: Record<string, string> = {
    NODE_ENV: 'development', // sin Swagger ni AWS Secrets, como el contenedor local
    VENDIX_PROCESS_ROLE: 'all',
    PORT: '0',
    DATABASE_URL: process.env.DATABASE_URL!,
    REDIS_HOST: process.env.B1_REDIS_HOST ?? '127.0.0.1',
    REDIS_PORT: process.env.B1_REDIS_PORT!,
    REDIS_PASSWORD: '',
    REDIS_DB: '0',
    JWT_SECRET: randomBytes(24).toString('hex'),
    JWT_REFRESH_SECRET: randomBytes(24).toString('hex'),
    JWT_EXPIRES_IN: '12h',
    JWT_REFRESH_EXPIRES_IN: '1d',
    PAYMENT_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    BASE_DOMAIN: 'aceptacion-b1.test',
    FRONTEND_URL: 'https://aceptacion-b1.test',
    STORE_GATE_ENFORCE: 'true',
    THROTTLE_LIMIT: '1000000',
    AWS_REGION: 'us-east-1',
    AWS_S3_BUCKET: 'aceptacion-b1',
    AWS_ACCESS_KEY_ID: 'simulado',
    AWS_SECRET_ACCESS_KEY: 'simulado',
    // Todo cliente de AWS, no solo S3, habla con el simulador.
    AWS_ENDPOINT_URL: s3.url,
    EMAIL_PROVIDER: 'console',
    MESSAGING_DRY_RUN: 'true',
    MONITOR_ENABLED: 'false',
  };
  const dotenv = path.join(BACKEND, '.env');
  const nombres = fs.existsSync(dotenv)
    ? fs.readFileSync(dotenv, 'utf8').split('\n').map((l) => /^\s*([A-Z0-9_]+)\s*=/.exec(l)?.[1]).filter((k): k is string => !!k)
    : [];
  for (const nombre of nombres) process.env[nombre] = '';
  Object.assign(process.env, fijas);
}

export async function levantar(): Promise<EntornoB1> {
  assertDisposableDatabase();
  if (!process.env.B1_REDIS_PORT) throw new Error('Falta B1_REDIS_PORT: corre los casos con correr.sh');
  const s3 = await levantarS3();
  fijarVariables(s3);
  process.chdir(BACKEND);

  const sql = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
  const registros: Registro[] = [];

  const common = await import('@nestjs/common');
  const core = await import('@nestjs/core');
  const anotar = (nivel: string) => (...partes: unknown[]) => {
    const texto = partes.map((p) => (typeof p === 'string' ? p : ((p as Error)?.stack ?? JSON.stringify(p)))).join(' ');
    registros.push({ nivel, texto });
    if (process.env.B1_LOGS === '1') process.stderr.write(`[${nivel}] ${texto.slice(0, 1500)}\n`);
  };
  const nada = () => undefined;
  common.Logger.overrideLogger({ log: nada, debug: nada, verbose: nada, warn: anotar('warn'), error: anotar('error'), fatal: anotar('fatal') });

  // `main.ts` arranca al importarlo: se toma la app que él mismo crea.
  const original = core.NestFactory.create.bind(core.NestFactory) as (...args: any[]) => Promise<INestApplication>;
  const escuchando = new Promise<{ app: INestApplication; url: string }>((resolve, reject) => {
    (core.NestFactory as any).create = async (modulo: unknown, ...resto: any[]) => {
      try {
        const app = await original(modulo, { abortOnError: false }, ...resto);
        // La app es un `Proxy` que ignora las asignaciones y llama al método real
        // con su propio `this`: se define la propiedad y se parte del prototipo.
        const { init, listen } = core.NestApplication.prototype as any;
        // `bootstrap()` no captura sus errores: un fallo al iniciar quedaría mudo.
        Object.defineProperty(app, 'init', {
          configurable: true,
          writable: true,
          value: async function (this: any) {
            const pendientes = vigilarArranque(app);
            const aviso = setTimeout(() => reject(new Error(`El arranque no termina. Siguen abiertos: ${[...pendientes].join(', ')}`)), 60_000);
            try {
              return await init.call(this);
            } catch (error) {
              reject(error as Error);
              throw error;
            } finally {
              clearTimeout(aviso);
            }
          },
        });
        Object.defineProperty(app, 'listen', {
          configurable: true,
          writable: true,
          value: async function (this: any) {
            try {
              desmontarCrons(app);
              const server = await listen.call(this, 0, '127.0.0.1');
              resolve({ app, url: `http://127.0.0.1:${server.address().port}` });
              return server;
            } catch (error) {
              reject(error as Error);
              throw error;
            }
          },
        });
        return app;
      } catch (error) {
        reject(error as Error);
        throw error;
      }
    };
  });
  await import('src/main');
  const { app, url } = await escuchando;
  (core.NestFactory as any).create = original;

  const llamar = async (metodo: string, ruta: string, o: OpcionesLlamada = {}): Promise<Respuesta> => {
    const inicio = performance.now();
    const res = await fetch(`${url}/api/${ruta}`, {
      method: metodo,
      headers: {
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.json !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: o.form ?? (o.json !== undefined ? JSON.stringify(o.json) : undefined),
      signal: AbortSignal.timeout(o.timeoutMs ?? 600_000),
    });
    const raw = Buffer.from(await res.arrayBuffer());
    const ms = performance.now() - inicio;
    let body: any = null;
    if ((res.headers.get('content-type') ?? '').includes('json')) body = JSON.parse(raw.toString('utf8'));
    return { status: res.status, body, data: body?.data ?? null, ms, raw, headers: res.headers };
  };

  const { ImportRunsService } = await import('src/domains/store/imports/runs/import-runs.service');
  const cola = (app.get(ImportRunsService, { strict: false }) as any).queue;
  const encolar = cola.add.bind(cola);
  cola.add = (nombre: string, datos: any, opciones: any) =>
    entorno.sinAnalisisVacio && datos?.revision === 0 && String(opciones?.jobId).endsWith('-r0') ? Promise.resolve(null) : encolar(nombre, datos, opciones);

  const entorno: EntornoB1 = {
    app,
    url,
    sinAnalisisVacio: true,
    sql,
    registros,
    s3,
    llamar,
    servicio: (clase) => app.get(clase as any, { strict: false }),
    cerrar: async () => {
      // Los hooks de cierre de los módulos cierran los workers de BullMQ.
      await Promise.race([app.close(), new Promise((r) => setTimeout(r, 15_000).unref())]).catch(nada);
      await sql.end().catch(nada);
      s3.cerrar();
    },
  };
  return entorno;
}

/** Ganchos de arranque que aún no terminan, por nombre de proveedor. */
function vigilarArranque(app: INestApplication): Set<string> {
  const pendientes = new Set<string>();
  const vistos = new Set<unknown>();
  for (const modulo of (app as any).container.getModules().values()) {
    for (const { instance } of modulo.providers.values()) {
      if (!instance || typeof instance !== 'object' || vistos.has(instance)) continue;
      vistos.add(instance);
      for (const gancho of ['onModuleInit', 'onApplicationBootstrap']) {
        const original = instance[gancho];
        if (typeof original !== 'function') continue;
        const nombre = `${instance.constructor?.name}.${gancho}`;
        instance[gancho] = async (...args: unknown[]) => {
          pendientes.add(nombre);
          try {
            return await original.apply(instance, args);
          } finally {
            pendientes.delete(nombre);
          }
        };
      }
    }
  }
  return pendientes;
}

function desmontarCrons(app: INestApplication): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SchedulerRegistry } = require('@nestjs/schedule');
  const registry = app.get(SchedulerRegistry, { strict: false }) as any;
  for (const nombre of [...registry.getCronJobs().keys()]) registry.deleteCronJob(nombre);
  for (const nombre of [...registry.getIntervals()]) registry.deleteInterval(nombre);
  for (const nombre of [...registry.getTimeouts()]) registry.deleteTimeout(nombre);
}

export const sha256 = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex');
export const espera = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Pico de memoria del proceso (RSS: incluye el hilo que lee el Excel), en MiB. */
export function medirMemoria(): { parar: () => { base: number; pico: number } } {
  const MIB = 1024 * 1024;
  const base = process.memoryUsage.rss() / MIB;
  let pico = base;
  const reloj = setInterval(() => (pico = Math.max(pico, process.memoryUsage.rss() / MIB)), 100);
  return {
    parar: () => {
      clearInterval(reloj);
      pico = Math.max(pico, process.memoryUsage.rss() / MIB);
      return { base: Math.round(base), pico: Math.round(pico) };
    },
  };
}

/** Evidencia por caso: una línea JSON por anotación, en `B1_EVIDENCIA`. */
export function anotarEvidencia(caso: string, datos: Record<string, unknown>): void {
  const linea = JSON.stringify({ caso, ...datos }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  if (process.env.B1_EVIDENCIA) fs.appendFileSync(process.env.B1_EVIDENCIA, `${linea}\n`);
}
