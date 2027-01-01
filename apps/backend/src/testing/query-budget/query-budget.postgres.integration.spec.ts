/**
 * Topes de consultas (QUI-1396): cuántas veces va a la base cada acción
 * principal, contando también lo que sigue haciendo después de responder. Arranca
 * la app completa y hace las acciones por HTTP; no mide tiempo, así que no
 * depende de la máquina.
 *
 * Si falla, el mensaje dice cuántas consultas sobran y cuáles se repiten. Sube
 * un tope solo si la consulta nueva es necesaria, y explícalo en el PR. Guía:
 * `skills/vendix-query-budget/SKILL.md`.
 *
 * De paso pide a Postgres el plan de cada búsqueda de esas acciones y falla si
 * alguna no tiene índice que la ayude en una tabla grande (QUI-1439).
 */
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { INestApplication, Type, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { NestFactory } from '@nestjs/core';
import { BullModule } from '@nestjs/bullmq';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Worker } from 'bullmq';
import * as forge from 'node-forge';
import { Client, Pool } from 'pg';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../destructive-e2e.guard';

/**
 * Consultas permitidas por acción: las que se midieron, sin holgura. «× 20» =
 * venta o remisión de 20 productos: si una consulta pasa a hacerse por producto,
 * ahí sobran 20.
 */
const BUDGET = {
  'Suscripción actual': 11,
  'Abrir una orden (× 20)': 59,
  'Historial de una orden': 8,
  // QUI-1505: +1 en las cuatro de cocina: si el pedido es programado (por índice único).
  'Cargar pantalla de cocina': 19,
  'Tablero súper admin': 17,
  'Carta completa': 15,
  'Caja abierta actual': 6,
  'Pérdidas y ganancias': 3,
  'Configuración de la tienda': 7,
  'Tendencia de ventas': 6,
  'Lista de órdenes': 19,
  'Lista de requisitos fiscales': 34,
  'Lista de productos': 23,
  'Impuestos': 6,
  'Resumen de PQR': 10,
  'Categorías más vendidas': 6,
  'Horario de la tienda': 4,
  'Tablero de la tienda': 11,
  'Estado fiscal de una venta': 7,
  // 32: las transferencias confirmadas y por confirmar del turno (QUI-1463).
  'Reporte de cierre de caja': 32,
  'Métodos de pago de la orden': 6,
  'Marcas': 7,
  'Ventas por canal': 6,
  'Resumen de soporte (súper admin)': 3,
  'Plano de mesas': 10,
  'Tope de UVT': 12,
  'Promociones activas': 9,
  'Movimientos de la caja': 8,
  'Vista previa de retenciones': 14,
  'Elegir formato de impresión': 16,
  // QUI-1526: +1, la dirección de entrega vigente del pedido (una lectura por id, no por producto).
  // QUI-1492: +1, si esa venta sumó a una tarjeta de fidelidad (una lectura por índice único; sin cliente no va).
  'Imprimir un formato (× 20)': 40,
  'Editar un producto': 33,
  'Cobrar en POS (× 1)': 219,
  'Cobrar en POS (× 20)': 542,
  'Emitir factura de una venta (× 20)': 351,
  // QUI-1458: +1, relee la línea con la orden bloqueada (pudo entregarse mientras tanto).
  'Cancelar un producto de una orden': 60,
  'Pagar una orden (× 19)': 515,
  // QUI-1458: +1, relee la cocina con la orden bloqueada (pudo deshacerse el «Listo»).
  'Entregar un producto de la orden': 75,
  'Recibir una remisión (× 20)': 154,
  'Abrir una mesa': 26,
  'Agregar productos a una mesa': 84,
  // QUI-1507: +1 en las tres de mesa: los ajustes, para saber si la comanda lista lo que no se prepara.
  'Abrir la cuenta de una mesa': 22,
  'Cocina: empezar ticket': 28,
  // QUI-1458: «Listo» no leía los ajustes de la tienda; con uno sabe si entrega solo.
  'Cocina: plato listo': 29,
  'Cocina: ticket listo': 31,
  // QUI-1458: +1, la misma relectura.
  'Entregar un producto de la mesa': 89,
  'Pagos de la mesa': 7,
  'Cerrar una mesa': 33,
  'Carrito tienda en línea': 33,
  'Resumen con IA del cierre de caja': 19,
  'Avisos de la campana': 5,
  'Avisos sin leer': 4,
} satisfies Record<string, number>;

/**
 * Tablas que en producción pasan de 20.000 filas o crecen con cada venta. Aquí
 * una búsqueda sin índice no se nota en desarrollo y frena a todas las tiendas.
 */
const BIG_TABLES = new Set([
  'accounting_entries',
  'accounting_entry_lines',
  'audit_logs',
  'bookings',
  'cash_register_movements',
  'chart_of_accounts',
  'dispatch_note_items',
  'dispatch_notes',
  'fiscal_status_audit_log',
  'inventory_cost_layers',
  'inventory_movements',
  'inventory_transactions',
  'inventory_valuation_snapshots',
  'invoice_items',
  'invoices',
  'kitchen_ticket_items',
  'kitchen_tickets',
  'notifications',
  'order_events',
  'order_item_taxes',
  'order_items',
  'orders',
  'payments',
  'stock_reservations',
  'table_sessions',
]);

/** Búsquedas sin índice aceptadas: `acción · tabla` → por qué. */
const WITHOUT_INDEX: Record<string, string> = {};

type Action = keyof typeof BUDGET;
type Json = Record<string, any>;
interface SqlCall {
  text: string;
  values?: unknown[];
}
interface Trace {
  sql: string[];
  /** Lo que recibió `pg` en cada una: texto y valores, para pedir su plan. */
  calls: SqlCall[];
  running: number;
  last: number;
  /** La acción ya se midió: lo que llegue después no es suyo. */
  closed: boolean;
}
interface Reply {
  status: number;
  body: Json;
  sql: string[];
  calls: SqlCall[];
}
interface Who {
  user: number;
  store?: number;
  app?: string;
}

const SHOP: Who = { user: 2, store: 3 };
const RESTAURANT: Who = { user: 2, store: 4 };
const PLATFORM: Who = { user: 1, app: 'VENDIX_ADMIN' };
/** La primera vuelta llena memorias temporales y no cuenta. */
const ROUNDS = 3;
/** Sin consultas nuevas durante este tiempo, la acción ya terminó del todo. */
const QUIET_MS = 300;
const JWT_SECRET = 'topes-de-consultas';
const FIXTURE = join(__dirname, 'query-budget.fixture.sql');

const DIAN_ACCEPTS =
  '<s:Envelope xmlns:s="x"><s:Body><b:ErrorMessage></b:ErrorMessage><b:IsValid>true</b:IsValid>' +
  '<b:StatusCode>00</b:StatusCode><b:StatusDescription>Procesado Correctamente.</b:StatusDescription>' +
  '<b:StatusMessage>x</b:StatusMessage></s:Body></s:Envelope>';
const AI_CHUNK = {
  id: 'x',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'prueba',
};
const AI_ANSWER =
  [
    { ...AI_CHUNK, choices: [{ index: 0, delta: { content: 'Resumen' } }] },
    {
      ...AI_CHUNK,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    },
  ]
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join('') + 'data: [DONE]\n\n';

/** Certificado de firma desechable. */
function signingCertificate(password: string): Buffer {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000);
  const name = [
    { name: 'commonName', value: 'Empresa de Prueba' },
    { type: '2.5.4.5', value: '800987654' },
  ];
  cert.setSubject(name);
  cert.setIssuer(name);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, {
    algorithm: '3des',
  });
  return Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary');
}

/** Las consultas que más se repiten: casi siempre ahí está la que sobra. */
function mostRepeated(sql: string[]): string {
  const times = new Map<string, number>();
  for (const text of sql) times.set(text, (times.get(text) ?? 0) + 1);
  return [...times]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([text, n]) => `  ${n}× ${text.replace(/\s+/g, ' ').slice(0, 180)}`)
    .join('\n');
}

/** Tablas grandes que un plan recorre enteras. */
function fullScans(node: Json): string[] {
  const own =
    node['Node Type'] === 'Seq Scan' && BIG_TABLES.has(node['Relation Name'])
      ? [node['Relation Name'] as string]
      : [];
  return [...own, ...((node.Plans ?? []) as Json[]).flatMap(fullScans)];
}

/**
 * El esquema de la prueba sale de `schema.prisma`, que no sabe expresar los
 * índices parciales ni por expresión: esos viven solo en su migración. Se crean
 * aquí desde el mismo archivo que corre en producción, solo los de tablas
 * grandes: los de texto de otras tablas piden funciones que esta base no tiene.
 */
function indexMigrations(): string[] {
  const root = join(__dirname, '../../../prisma/migrations');
  return readdirSync(root)
    .sort()
    .map((name) => join(root, name, 'migration.sql'))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf8').replace(/--.*$/gm, '').trim())
    .filter((sql) => {
      if (/^DROP INDEX CONCURRENTLY IF EXISTS [^;]+;?$/i.test(sql)) return true;
      const created =
        /^CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS \S+\s+ON (?:"?public"?\.)?"?(\w+)"?[^;]+;?$/i.exec(
          sql,
        );
      return !!created && BIG_TABLES.has(created[1]);
    });
}

describeDestructiveE2E('Topes de consultas por acción (QUI-1396)', () => {
  const traces = new Map<string, Trace>();
  const current = new AsyncLocalStorage<Trace>();
  const best = new Map<string, string[]>();
  const errors = new Map<string, string>();
  /** Cada búsqueda distinta, con la primera acción que la hizo. */
  const searches = new Map<string, { action: string; call: SqlCall }>();
  const originalQuery = Client.prototype.query;
  const originalConnect = Pool.prototype.connect;
  const originalFetch = global.fetch;
  let app: INestApplication | undefined;
  let db: Client;
  let jwt: JwtService;
  let port = 0;
  let requests = 0;
  let round = 0;

  const rows = async (sql: string, params: unknown[] = []): Promise<Json[]> =>
    (await db.query(sql, params)).rows;
  const id = async (sql: string, params: unknown[] = []): Promise<number> =>
    Number((await rows(sql, params))[0].id);

  const send = (
    who: Who,
    method: string,
    path: string,
    body?: Json,
  ): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const key = String(++requests);
      const token = jwt.sign(
        {
          sub: who.user,
          email: 'x',
          organization_id: who.app === 'VENDIX_ADMIN' ? 1 : 2,
          store_id: who.store,
          app_type: who.app ?? 'STORE_ADMIN',
        },
        { secret: JWT_SECRET, expiresIn: '1h' },
      );
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: `/api/${path}`,
          timeout: 60_000,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            'x-topes': key,
            ...(who.store ? { 'x-store-id': String(who.store) } : {}),
          },
        },
        (res) => {
          let text = '';
          res.on('data', (part) => (text += part));
          res.on('end', async () => {
            const trace = traces.get(key);
            while (trace && (trace.running || Date.now() - trace.last < QUIET_MS)) {
              await new Promise((wake) => setTimeout(wake, 25));
            }
            if (trace) trace.closed = true;
            let json: Json;
            try {
              json = JSON.parse(text);
            } catch {
              json = { text };
            }
            resolve({
              status: res.statusCode ?? 0,
              body: json,
              sql: trace?.sql ?? [],
              calls: trace?.calls ?? [],
            });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error(`Sin respuesta: ${path}`)));
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });

  /** Paso necesario para llegar a una acción; no se mide. */
  const step = async (
    who: Who,
    method: string,
    path: string,
    body?: Json,
  ): Promise<Json> => {
    const reply = await send(who, method, path, body);
    if (reply.status > 299) {
      throw new Error(
        `${method} ${path} → ${reply.status} ${JSON.stringify(reply.body).slice(0, 400)}`,
      );
    }
    return reply.body;
  };

  /**
   * Hace la acción y guarda su menor número de consultas: dos asientos a la vez
   * pueden pedir el mismo consecutivo y repetir su intento.
   */
  const act = async (
    name: Action,
    who: Who,
    method: string,
    path: string,
    body?: Json,
  ): Promise<Json> => {
    const reply = await send(who, method, path, body);
    // El resumen con IA avisa sus fallos dentro de una respuesta 200.
    if (reply.status > 299 || /"type":"error"/.test(reply.body.text ?? '')) {
      const detail = `${method} ${path} → ${reply.status} ${JSON.stringify(reply.body).slice(0, 400)}`;
      errors.set(name, detail);
      return reply.body;
    }
    for (const call of reply.calls) {
      if (!searches.has(call.text)) searches.set(call.text, { action: name, call });
    }
    if (round === 0) return reply.body;
    const before = best.get(name);
    if (!before || reply.sql.length < before.length) best.set(name, reply.sql);
    return reply.body;
  };

  /** Un flujo roto no tapa la medida de los demás. */
  const flow = async (names: Action[], run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      for (const name of names) {
        if (!best.has(name) && !errors.has(name)) errors.set(name, detail);
      }
    }
  };

  async function boot(): Promise<void> {
    assertDisposableDatabase();
    Object.assign(process.env, {
      VENDIX_PROCESS_ROLE: 'api',
      NODE_ENV: 'development',
      JWT_SECRET,
      JWT_REFRESH_SECRET: JWT_SECRET,
      DIAN_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      PAYMENT_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      REDIS_HOST: process.env.QUERY_BUDGET_REDIS_HOST ?? '127.0.0.1',
      REDIS_PORT: process.env.QUERY_BUDGET_REDIS_PORT ?? '6379',
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'x',
      AWS_SECRET_ACCESS_KEY: 'x',
      AWS_S3_BUCKET: 'x',
      S3_BUCKET_NAME: 'x',
      AWS_EC2_METADATA_DISABLED: 'true',
      THROTTLE_LIMIT: '1000000',
    });

    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    if ((await rows('select 1 from organizations limit 1')).length) {
      throw new Error(
        'Topes de consultas necesita una base recién creada: sus tiendas usan ids fijos.',
      );
    }

    // Las semillas narran cada fila; aquí solo importa si fallan.
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const seeds = '../../../prisma/seeds';
    const { getPrismaClient, disconnectPrisma } = await import(
      '../../../prisma/seeds/shared/client'
    );
    const prisma = getPrismaClient();
    for (const [file, name] of [
      ['default-templates', 'seedDefaultTemplates'],
      ['permissions-roles', 'seedPermissionsAndRoles'],
      ['system-payment-methods', 'seedSystemPaymentMethods'],
      ['organizations-stores', 'seedOrganizationsAndStores'],
      ['users', 'seedUsers'],
      ['inventory-locations', 'seedInventoryLocations'],
      ['ai-engine-apps', 'seedAIEngineApps'],
      ['subscription-plans', 'seedSubscriptionPlans'],
      ['print-templates', 'seedPrintTemplates'],
      ['fiscal-rule-sets', 'seedFiscalRuleSets'],
    ]) {
      const seed = await import(`${seeds}/${file}.seed`);
      await seed[name](prisma);
    }

    // El motor de IA lee su proveedor al arrancar.
    await db.query(
      `insert into ai_engine_configs(provider,sdk_type,label,model_id,base_url,api_key_ref,is_default,is_active,model_type)
       values ('Prueba','openai_compatible','prueba','prueba','http://ia.invalid/v1','sk-prueba',true,true,'text')`,
    );

    const { AppModule } = await import('../../app.module');
    const { EncryptionService } = await import(
      '../../common/services/encryption.service'
    );
    const { S3Service } = await import('../../common/services/s3.service');
    const { FiscalObligationDetectorJob } = await import(
      '../../jobs/fiscal-obligation-detector.job'
    );
    const { requestIdMiddleware } = await import(
      '../../common/middleware/request-id.middleware'
    );

    const password = 'clave';
    const certificate = signingCertificate(password);
    jest.spyOn(S3Service.prototype, 'downloadImage').mockResolvedValue(certificate);
    jest
      .spyOn(S3Service.prototype, 'uploadFile')
      .mockImplementation((_file, key) => Promise.resolve(key));
    // Vender y facturar programan esta revisión fiscal para 5 s después: según la
    // velocidad de la máquina caía dentro de una acción u otra. No se cuenta.
    jest
      .spyOn(FiscalObligationDetectorJob.prototype, 'detectOrganization')
      .mockResolvedValue(undefined);
    // Nada sale a internet: solo contestan los dobles de la DIAN y de la IA.
    global.fetch = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('ia.invalid')) {
        return new Response(AI_ANSWER, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (/dian/i.test(url)) return new Response(DIAN_ACCEPTS, { status: 200 });
      throw new Error(`Topes de consultas no sale a internet: ${url}`);
    }) as typeof fetch;

    Client.prototype.query = function (this: Client, ...args: any[]) {
      const trace = current.getStore();
      const text = typeof args[0] === 'string' ? args[0] : String(args[0]?.text);
      const result = (originalQuery as any).apply(this, args);
      // Prisma a veces pregunta por una relación vacía (`IN (NULL)`) y a veces no.
      if (!trace || trace.closed || text.includes('IN (NULL)')) return result;
      trace.sql.push(text);
      trace.calls.push({
        text,
        values: args[0]?.values ?? (Array.isArray(args[1]) ? args[1] : undefined),
      });
      trace.running++;
      const finish = () => {
        trace.running--;
        trace.last = Date.now();
      };
      Promise.resolve(result).then(finish, finish);
      return result;
    } as typeof Client.prototype.query;

    // Una consulta que esperó conexión sale en el contexto de quien la soltó: sin
    // esto no se anotaba en su acción y la cuenta cambiaba de una vez a otra.
    Pool.prototype.connect = function (this: Pool, callback?: any) {
      return (originalConnect as any).call(
        this,
        callback ? AsyncResource.bind(callback) : undefined,
      );
    } as typeof Pool.prototype.connect;

    // Igual que `VENDIX_PROCESS_ROLE=api` en main.ts: sin colas ni tareas
    // programadas, que consultarían la base en medio de la medida.
    class DormantWorker extends Worker {
      constructor(name: string, processor?: any, opts?: any) {
        super(name, processor, { ...(opts ?? {}), autorun: false });
      }
    }
    BullModule.workerClass = DormantWorker as unknown as Type;

    app = await NestFactory.create(AppModule, { logger: false });
    app.use((req: http.IncomingMessage, res: http.ServerResponse, next: () => void) => {
      const key = req.headers['x-topes'];
      if (typeof key !== 'string') return next();
      const trace: Trace = { sql: [], calls: [], running: 0, last: Date.now(), closed: false };
      traces.set(key, trace);
      current.run(trace, next);
    });
    app.use(requestIdMiddleware);
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.setGlobalPrefix('api');
    await app.init();
    const scheduler = app.get(SchedulerRegistry, { strict: false });
    for (const name of [...scheduler.getCronJobs().keys()]) scheduler.deleteCronJob(name);
    for (const name of [...scheduler.getIntervals()]) scheduler.deleteInterval(name);
    for (const name of [...scheduler.getTimeouts()]) scheduler.deleteTimeout(name);
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
    jwt = new JwtService({});

    const encryption = app.get(EncryptionService, { strict: false });
    await db.query(
      readFileSync(FIXTURE, 'utf8')
        .replace('__PIN__', encryption.encrypt('12345'))
        .replace('__CLAVE__', encryption.encrypt(password))
        .replace('__LLAVE__', encryption.encrypt('a'.repeat(40))),
    );
    // Cuentas contables de las dos tiendas, ya creadas sus entidades.
    const { seedDefaultPuc } = await import('../../../prisma/seeds/default-puc.seed');
    await seedDefaultPuc(2, prisma);
    await disconnectPrisma();
    log.mockRestore();
    for (const sql of indexMigrations()) await db.query(sql);
    await db.query('analyze');
  }

  async function measure(): Promise<void> {
    const customer = await id("select min(id) id from users where username like 'qb-cli%'");
    const supplier = await id("select id from suppliers where code='QBP'");
    const location = await id('select min(id) id from inventory_locations where store_id=3');
    const order = await id("select id from orders where order_number='QBH3-11'");
    const unbilled = await id("select id from orders where order_number='QBH3-13'");
    const session = await id('select id from cash_register_sessions where store_id=3');
    const menu = await id("select id from menus where name='Carta de prueba'");
    const cash = (store: number) =>
      id(
        `select p.id from store_payment_methods p join system_payment_methods s
           on s.id=p.system_payment_method_id where p.store_id=$1 and s.type='cash' order by 1 limit 1`,
        [store],
      );
    const cash3 = await cash(3);
    const cash4 = await cash(4);
    const tables = await rows("select id from tables where public_token like 'qb-%' order by id");
    const dish = await id("select id from products where sku='QB-PL-1'");
    const drink = await id("select id from products where sku='QB-4-1'");
    const extra = await id('select min(id) id from product_options');
    const products = await rows(
      `select id, name, base_price::float price from products
        where store_id=3 and sku like 'QB-3-%' order by id limit 21`,
    );
    const lines = products.slice(0, 20).map((p) => ({
      product_id: p.id,
      product_name: p.name,
      quantity: 1,
      unit_price: p.price,
      total_price: p.price,
      tax_rate: 0.19,
    }));
    const sale = (items: typeof lines, more: Json = {}): Json => {
      const total = items.reduce((sum, item) => sum + item.total_price, 0);
      return {
        items,
        subtotal: total,
        tax_amount: 0,
        total_amount: total,
        currency: 'COP',
        requires_payment: true,
        payment_form: '1',
        delivery_type: 'direct_delivery',
        store_payment_method_id: cash3,
        amount_received: 99_999_999,
        customer_id: customer,
        ...more,
      };
    };
    const day = (offset: number) =>
      new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const dates = `date_from=${day(-30)}&date_to=${day(0)}`;

    const reads: [Action, string, Who?][] = [
      ['Suscripción actual', 'store/subscriptions/current'],
      ['Abrir una orden (× 20)', `store/orders/${order}`],
      ['Historial de una orden', `store/orders/${order}/timeline`],
      ['Cargar pantalla de cocina', 'store/kitchen-fire/snapshot', RESTAURANT],
      ['Tablero súper admin', 'superadmin/dashboard/stats', PLATFORM],
      ['Carta completa', `store/menus/${menu}/full`, RESTAURANT],
      ['Caja abierta actual', 'store/cash-registers/sessions/active'],
      ['Pérdidas y ganancias', `store/analytics/financial/profit-loss?${dates}`],
      ['Configuración de la tienda', 'store/settings'],
      ['Tendencia de ventas', `store/analytics/sales/trends?${dates}`],
      ['Lista de órdenes', 'store/orders?limit=20'],
      ['Lista de requisitos fiscales', 'store/fiscal/config-checklist'],
      ['Lista de productos', 'store/products?pos_optimized=true&limit=50'],
      ['Impuestos', 'store/taxes?limit=100'],
      ['Resumen de PQR', 'superadmin/support/pqrs/stats', PLATFORM],
      ['Categorías más vendidas', `store/analytics/sales/by-category?${dates}`],
      ['Horario de la tienda', 'store/business-hours'],
      ['Tablero de la tienda', 'store/stores/dashboard/stats'],
      ['Estado fiscal de una venta', `store/invoicing/pos/orders/${order}/fiscal-status`],
      ['Reporte de cierre de caja', `store/cash-registers/sessions/${session}/close-report`],
      ['Métodos de pago de la orden', 'store/orders/payment-methods'],
      ['Marcas', 'store/brands?limit=50'],
      ['Ventas por canal', `store/analytics/sales/by-channel?${dates}`],
      ['Resumen de soporte (súper admin)', 'superadmin/support/tickets/stats', PLATFORM],
      ['Plano de mesas', 'store/tables/floor-map', RESTAURANT],
      ['Tope de UVT', 'store/invoicing/uvt-threshold'],
      ['Promociones activas', 'store/promotions/active'],
      ['Avisos de la campana', 'store/notifications?limit=20'],
      ['Avisos sin leer', 'store/notifications/unread-count'],
      ['Movimientos de la caja', `store/cash-registers/sessions/${session}/movements`],
      [
        'Resumen con IA del cierre de caja',
        `store/cash-registers/sessions/${session}/ai-summary?regenerate=true`,
      ],
    ];

    for (round = 0; round < ROUNDS; round++) {
      for (const [name, path, who] of reads) {
        await flow([name], async () => void (await act(name, who ?? SHOP, 'GET', path)));
      }

      await flow(['Vista previa de retenciones'], async () => {
        await act('Vista previa de retenciones', SHOP, 'POST', 'store/withholding-tax/preview', {
          role: 'suffered',
          customer_id: customer,
          base: 1_500_000,
          ivaAmount: 285_000,
          items: [
            { base: 1_000_000, ivaAmount: 190_000, product_type: 'physical' },
            { base: 500_000, ivaAmount: 95_000, product_type: 'service' },
          ],
        });
      });
      await flow(['Elegir formato de impresión', 'Imprimir un formato (× 20)'], async () => {
        await act('Elegir formato de impresión', SHOP, 'POST', 'store/print-formats/resolve-for-document', {
          document_type: 'pos_order',
          document_id: unbilled,
          engine: 'html',
          include_payment_status: true,
        });
        await act('Imprimir un formato (× 20)', SHOP, 'POST', 'store/print-formats/render', {
          format_type: 'pos_sale_ticket',
          document_id: unbilled,
          engine: 'html',
        });
      });
      await flow(['Editar un producto'], async () => {
        await act('Editar un producto', SHOP, 'PATCH', `store/products/${products[20].id}`, {
          name: `Producto editado ${round}`,
        });
      });

      await flow(
        ['Cobrar en POS (× 1)', 'Cobrar en POS (× 20)', 'Emitir factura de una venta (× 20)'],
        async () => {
          await act('Cobrar en POS (× 1)', SHOP, 'POST', 'store/payments/pos', sale(lines.slice(0, 1)));
          const sold = await act('Cobrar en POS (× 20)', SHOP, 'POST', 'store/payments/pos', sale(lines));
          await act(
            'Emitir factura de una venta (× 20)',
            SHOP,
            'POST',
            `store/invoicing/pos/orders/${sold.data.order.id}/emit`,
            {},
          );
        },
      );

      await flow(['Cancelar un producto de una orden', 'Pagar una orden (× 19)'], async () => {
        const draft = await step(
          SHOP,
          'POST',
          'store/payments/pos',
          sale(lines, {
            is_draft: true,
            requires_payment: false,
            store_payment_method_id: undefined,
            amount_received: undefined,
          }),
        );
        const flowPath = `store/orders/${draft.data.order.id}/flow`;
        const line = await id('select min(id) id from order_items where order_id=$1', [
          draft.data.order.id,
        ]);
        await act('Cancelar un producto de una orden', SHOP, 'PATCH', `${flowPath}/items/${line}/cancel`, {
          reason: 'cambia',
        });
        await act('Pagar una orden (× 19)', SHOP, 'POST', `${flowPath}/pay`, {
          store_payment_method_id: cash3,
          payment_type: 'direct',
          amount_received: 99_999_999,
        });
      });

      await flow(['Entregar un producto de la orden'], async () => {
        const pickup = await step(
          SHOP,
          'POST',
          'store/payments/pos',
          sale(lines.slice(0, 5), { delivery_type: 'pickup' }),
        );
        const line = await id('select min(id) id from order_items where order_id=$1', [
          pickup.data.order.id,
        ]);
        await act(
          'Entregar un producto de la orden',
          SHOP,
          'PATCH',
          `store/orders/${pickup.data.order.id}/flow/items/${line}/deliver`,
          {},
        );
      });

      await flow(['Recibir una remisión (× 20)'], async () => {
        const note = await step(SHOP, 'POST', 'store/dispatch-notes/purchase-receipt', {
          direction: 'inbound',
          subtype: 'purchase_receipt',
          reason: 'normal_purchase',
          supplier_id: supplier,
          to_location_id: location,
          items: lines.map((line) => ({
            product_id: line.product_id,
            ordered_quantity: 3,
            dispatched_quantity: 3,
            unit_price: 900,
            location_id: location,
          })),
        });
        await step(SHOP, 'POST', `store/dispatch-notes/${note.data.id}/confirm`, {});
        await act(
          'Recibir una remisión (× 20)',
          SHOP,
          'POST',
          `store/dispatch-notes/${note.data.id}/receive`,
          {},
        );
      });

      await flow(
        [
          'Abrir una mesa',
          'Agregar productos a una mesa',
          'Abrir la cuenta de una mesa',
          'Cocina: empezar ticket',
          'Cocina: plato listo',
          'Cocina: ticket listo',
          'Entregar un producto de la mesa',
          'Pagos de la mesa',
          'Cerrar una mesa',
        ],
        async () => {
          const opened = await act('Abrir una mesa', RESTAURANT, 'POST', 'store/table-sessions', {
            table_id: tables[round].id,
            guest_count: 2,
          });
          const table = opened.data.id ?? opened.data.session?.id;
          const path = `store/table-sessions/${table}`;
          await act('Agregar productos a una mesa', RESTAURANT, 'POST', `${path}/add-items`, {
            items: [
              { product_id: dish, quantity: 1 },
              { product_id: dish, quantity: 2, notes: 'sin sal' },
              { product_id: drink, quantity: 2 },
            ],
          });
          await act('Abrir la cuenta de una mesa', RESTAURANT, 'GET', path);
          const bill = await id('select order_id id from table_sessions where id=$1', [table]);
          const items = await rows(
            'select id, product_id from order_items where order_id=$1 order by id',
            [bill],
          );
          await step(RESTAURANT, 'POST', 'store/kitchen-fire', {
            order_id: bill,
            order_item_ids: items.filter((i) => i.product_id === dish).map((i) => i.id),
          });
          const [plate] = await rows(
            `select i.id, i.kitchen_ticket_id ticket from kitchen_ticket_items i
               join kitchen_tickets k on k.id=i.kitchen_ticket_id where k.order_id=$1 order by i.id`,
            [bill],
          );
          const kitchen = 'store/kitchen-fire';
          await act('Cocina: empezar ticket', RESTAURANT, 'POST', `${kitchen}/tickets/${plate.ticket}/start`, {});
          await act('Cocina: plato listo', RESTAURANT, 'POST', `${kitchen}/ticket-items/${plate.id}/ready`, {});
          await act('Cocina: ticket listo', RESTAURANT, 'POST', `${kitchen}/tickets/${plate.ticket}/ready`, {});
          const served = items.find((i) => i.product_id === drink);
          await act(
            'Entregar un producto de la mesa',
            RESTAURANT,
            'PATCH',
            `${path}/items/${served?.id}/deliver`,
            {},
          );
          await act('Pagos de la mesa', RESTAURANT, 'GET', `${path}/payments`);
          await step(RESTAURANT, 'POST', 'store/payments/pos', {
            ...sale([], { store_payment_method_id: cash4, customer_id: undefined }),
            items: undefined,
            table_session_id: table,
          });
          await act('Cerrar una mesa', RESTAURANT, 'POST', `${path}/close`, {});
        },
      );

      await flow(['Carrito tienda en línea'], async () => {
        const buyer: Who = { user: customer, store: 4, app: 'STORE_ECOMMERCE' };
        await step(buyer, 'POST', 'ecommerce/cart/items', {
          product_id: drink,
          quantity: 1,
          option_ids: [extra],
        });
        await act('Carrito tienda en línea', buyer, 'GET', 'ecommerce/cart');
      });
    }
  }

  beforeAll(async () => {
    await boot();
    await measure();
    if (process.env.QUERY_BUDGET_PRINT || process.env.CI) {
      const found = [...best].map(([name, sql]) => `  '${name}': ${sql.length},`);
      process.stdout.write(
        `${found.join('\n')}\n${[...errors].map((e) => e.join(': ')).join('\n')}\n`,
      );
    }
  }, 300_000);

  afterAll(async () => {
    Client.prototype.query = originalQuery;
    Pool.prototype.connect = originalConnect;
    global.fetch = originalFetch;
    await app?.close();
    await db?.end();
  }, 60_000);

  it.each(Object.entries(BUDGET))('%s: máximo %i consultas', (name, max) => {
    const failure = errors.get(name);
    if (failure) throw new Error(`«${name}» no respondió bien: ${failure}`);
    const sql = best.get(name);
    if (!sql?.length) throw new Error(`«${name}» no se midió: ninguna consulta registrada.`);
    if (sql.length > max) {
      throw new Error(
        `«${name}» ahora hace ${sql.length} consultas a la base y su tope es ${max} ` +
          `(sobran ${sql.length - max}). Las más repetidas:\n${mostRepeated(sql)}\n` +
          'Junta las lecturas o quita la que sobra. Si la consulta nueva es necesaria, sube el ' +
          'tope en query-budget.postgres.integration.spec.ts y explícalo en el PR. ' +
          'Guía: skills/vendix-query-budget/SKILL.md',
      );
    }
  });

  /**
   * Con pocas filas Postgres recorre la tabla aunque tenga índice. Al quitarle
   * esa opción y la de leer un índice entero en orden, solo queda recorrerla
   * cuando NINGÚN índice sirve para lo que se busca.
   */
  it('ninguna búsqueda recorre entera una tabla grande (QUI-1439)', async () => {
    const found: string[] = [];
    let checked = 0;
    await db.query('set enable_seqscan = off');
    await db.query('set enable_indexscan = off');
    await db.query('set enable_indexonlyscan = off');
    for (const { action, call } of searches.values()) {
      if (!/^\s*(select|with|update|delete)\b/i.test(call.text)) continue;
      checked++;
      const [plan] = await rows(`explain (format json) ${call.text}`, call.values ?? []);
      for (const table of new Set(fullScans(plan['QUERY PLAN'][0].Plan))) {
        if (WITHOUT_INDEX[`${action} · ${table}`]) continue;
        const text = call.text.replace(/\s+/g, ' ');
        const from = Math.max(0, text.search(/\bfrom\b/i));
        found.push(`«${action}» recorre toda la tabla ${table}:\n  … ${text.slice(from, from + 400)}`);
      }
    }
    expect(checked).toBeGreaterThan(200);
    if (found.length) {
      throw new Error(
        `${found.length} búsqueda(s) sin índice en tablas grandes:\n${found.join('\n')}\n` +
          'Filtra por una columna con índice o crea uno (una migración con un solo ' +
          'CREATE INDEX CONCURRENTLY). Guía: skills/vendix-query-budget/SKILL.md',
      );
    }
  });
});
