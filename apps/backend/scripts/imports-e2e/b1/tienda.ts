/* eslint-disable @typescript-eslint/no-explicit-any */
import * as bcrypt from 'bcrypt';
import { DefaultChartOfAccountsSeederService } from 'src/common/services/default-chart-of-accounts-seeder.service';
import { RequestContextService } from 'src/common/context/request-context.service';
import { anotarEvidencia, CLAVE, espera, sha256, type EntornoB1, type Respuesta } from './entorno';

/** Tiendas de prueba y el recorrido de una importación, siempre por HTTP. */

export type Rol = 'owner' | 'admin' | 'manager' | 'cashier';

export interface Persona {
  id: number;
  email: string;
  token: string;
  login: any;
}

export interface Tienda {
  organization_id: number;
  store_id: number;
  slug: string;
  bodegas: { id: number; nombre: string }[];
  dueno: Persona;
}

let n = 0;
const TAG = `${process.pid.toString(36)}${Date.now().toString(36)}`;
export const unico = (): string => `${TAG}${(++n).toString(36)}`;

const uno = async (e: EntornoB1, sql: string, valores: unknown[] = []): Promise<any> => (await e.sql.query(sql, valores)).rows[0];

export async function crearPersona(
  e: EntornoB1,
  t: { organization_id: number; store_id: number; slug: string },
  rol: Rol,
): Promise<Persona> {
  const tag = unico();
  const email = `${rol}-${tag}@aceptacion.test`;
  const user = await uno(
    e,
    `INSERT INTO users (username, email, password, first_name, last_name, organization_id, main_store_id, state, email_verified, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'Prueba', $5, $6, 'active', true, now(), now()) RETURNING id`,
    [`${rol}-${tag}`, email, await bcrypt.hash(CLAVE, 4), rol, t.organization_id, t.store_id],
  );
  await e.sql.query('INSERT INTO store_users (store_id, user_id) VALUES ($1, $2)', [t.store_id, user.id]);
  const role = await uno(e, 'SELECT id FROM roles WHERE name = $1 AND organization_id IS NULL', [rol]);
  if (!role) throw new Error(`La base no tiene el rol ${rol}`);
  await e.sql.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [user.id, role.id]);
  await e.sql.query(`INSERT INTO user_settings (user_id, app_type, config, created_at, updated_at) VALUES ($1, 'STORE_ADMIN', '{}', now(), now())`, [user.id]);
  const res = await e.llamar('POST', 'auth/login', { json: { email, password: CLAVE, store_slug: t.slug } });
  const token = res.data?.access_token ?? res.data?.tokens?.access_token;
  if (!token) throw new Error(`No entró ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  return { id: user.id, email, token, login: res.data };
}

export async function crearTienda(
  e: EntornoB1,
  o: { bodegas?: string[]; organization_id?: number; sinCuentas?: boolean } = {},
): Promise<Tienda> {
  const tag = unico();
  const organization_id =
    o.organization_id ??
    (
      await uno(
        e,
        `INSERT INTO organizations (name, slug, email, state, created_at, updated_at) VALUES ($1, $2, $3, 'active', now(), now()) RETURNING id`,
        [`Org ${tag}`, `org-${tag}`, `org-${tag}@aceptacion.test`],
      )
    ).id;
  const slug = `tienda-${tag}`;
  const store = await uno(
    e,
    `INSERT INTO stores (organization_id, name, slug, tax_id, onboarding, created_at, updated_at) VALUES ($1, $2, $3, $4, true, now(), now()) RETURNING id`,
    [organization_id, `Tienda ${tag}`, slug, String(900_000_000 + Math.floor(Math.random() * 99_000_000))],
  );
  await e.sql.query(
    `INSERT INTO store_subscriptions (store_id, state, current_period_end, effective_price, vendix_base_price, auto_renew, resolved_features)
     VALUES ($1, 'active', now() + interval '1 year', 0, 0, false, '{}')`,
    [store.id],
  );
  const bodegas: Tienda['bodegas'] = [];
  for (const [i, nombre] of (o.bodegas ?? ['Principal']).entries()) {
    const b = await uno(
      e,
      `INSERT INTO inventory_locations (organization_id, store_id, name, code, type, is_active, is_default, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'store', true, $5, now(), now()) RETURNING id`,
      [organization_id, store.id, nombre, `B${i + 1}-${tag}`.slice(0, 50), i === 0],
    );
    bodegas.push({ id: b.id, nombre });
  }
  const base = { organization_id, store_id: store.id, slug };
  const dueno = await crearPersona(e, base, 'owner');
  if (!o.sinCuentas) {
    // El mismo sembrador que usa la app al crear la tienda (contrato contable §4).
    await RequestContextService.runIsolated(
      { ...base, user_id: dueno.id, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: [] } as any,
      () => e.servicio(DefaultChartOfAccountsSeederService).seed({ organization_id, store_id: store.id }),
    );
  }
  return { ...base, bodegas, dueno };
}

export interface Archivo {
  nombre: string;
  contenido: Buffer;
  mime?: string;
}

const MIMES: Record<string, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  txt: 'text/plain',
  pdf: 'application/pdf',
  png: 'image/png',
  json: 'application/json',
  zip: 'application/zip',
  xml: 'application/xml',
};
export const mimeDe = (a: Archivo): string => a.mime ?? MIMES[a.nombre.split('.').pop() ?? ''] ?? 'application/octet-stream';

const EN_CURSO = ['uploaded', 'analyzing', 'queued', 'applying'];

/** Una importación como la hace la pantalla: solo rutas HTTP de `store/imports`. */
export class Importacion {
  id!: string;
  vista: any;
  tiempos: Record<string, number> = {};

  constructor(
    readonly e: EntornoB1,
    readonly tienda: Tienda,
    readonly quien: Persona = tienda.dueno,
  ) {}

  ruta(sufijo = ''): string {
    return `store/imports/${this.id}${sufijo}`;
  }

  async pedir(metodo: string, sufijo: string, json?: unknown): Promise<Respuesta> {
    return this.e.llamar(metodo, this.ruta(sufijo), { token: this.quien.token, json });
  }

  /** Igual que `pedir`, pero falla si la respuesta no es 2xx. */
  async exigir(metodo: string, sufijo: string, json?: unknown): Promise<Respuesta> {
    const res = await this.pedir(metodo, sufijo, json);
    if (res.status >= 300) throw new Error(`${metodo} ${sufijo || '/'} → ${res.status} ${JSON.stringify(res.body).slice(0, 800)}`);
    return res;
  }

  async crear(context?: { module: string; movement?: string }): Promise<this> {
    const res = await this.e.llamar('POST', 'store/imports', { token: this.quien.token, json: context ? { context } : {} });
    if (res.status !== 201) throw new Error(`crear → ${res.status} ${JSON.stringify(res.body)}`);
    this.vista = res.data;
    this.id = res.data.public_id;
    return this;
  }

  /** Hasta 5 MB va por el formulario; por encima, por el enlace directo. */
  async subir(a: Archivo): Promise<number> {
    const inicio = performance.now();
    const id = a.contenido.length > 5 * 1024 * 1024 ? await this.subirDirecto(a) : await this.subirPequeno(a);
    this.tiempos.subir = (this.tiempos.subir ?? 0) + performance.now() - inicio;
    return id;
  }

  async subirPequeno(a: Archivo): Promise<number> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(a.contenido)], { type: mimeDe(a) }), a.nombre);
    form.append('sha256', sha256(a.contenido));
    const res = await this.e.llamar('POST', this.ruta('/sources'), { token: this.quien.token, form });
    if (res.status !== 201) throw new Error(`subir ${a.nombre} → ${res.status} ${JSON.stringify(res.body)}`);
    return res.data.source_id;
  }

  async subirDirecto(a: Archivo): Promise<number> {
    const res = await this.exigir('POST', '/upload-url', {
      file_name: a.nombre,
      size_bytes: a.contenido.length,
      mime: mimeDe(a),
      sha256: sha256(a.contenido),
    });
    const { 'Content-Length': _largo, ...headers } = res.data.headers; // la pone el navegador
    const put = await fetch(res.data.upload_url, { method: 'PUT', headers, body: new Uint8Array(a.contenido) });
    if (!put.ok) throw new Error(`PUT directo → ${put.status} ${await put.text()}`);
    return res.data.source_id;
  }

  async ver(): Promise<any> {
    this.vista = (await this.exigir('GET', '')).data;
    return this.vista;
  }

  /** Con `B1_LOGS=1`, deja la vista y las tarjetas en el registro del caso. */
  private async detallar(paso: string): Promise<void> {
    if (process.env.B1_LOGS !== '1') return;
    anotarEvidencia(`detalle:${expect.getState().currentTestName}`, { paso, vista: this.vista, decisiones: (await this.decisiones()).filter((d) => d.status === 'open') });
  }

  /** Espera a que el servidor suelte la importación. */
  async asentar(maxMs = 600_000): Promise<any> {
    const limite = Date.now() + maxMs;
    for (;;) {
      const { rows } = await this.e.sql.query('SELECT status FROM import_runs WHERE public_id = $1', [this.id]);
      if (!EN_CURSO.includes(rows[0]?.status)) return this.ver();
      if (Date.now() > limite) throw new Error(`La importación sigue en ${rows[0]?.status} después de ${maxMs} ms`);
      await espera(100);
    }
  }

  /** Analiza y responde «Stock inicial» a cada tarjeta «¿Qué es la columna Cantidad?», que B1 siempre hace. */
  async analizar(maxMs?: number): Promise<any> {
    await this.ver();
    const inicio = performance.now();
    await this.exigir('POST', '/analyze', { revision: this.vista.revision });
    await this.asentar(maxMs);
    this.tiempos.analizar = performance.now() - inicio;
    await this.detallar('analizada');
    const cantidades = (await this.decisiones()).filter((d) => d.kind === 'column_movement' && d.status === 'open');
    for (const _ of cantidades) this.tiempos.responder_cantidad = (await this.decidir('column_movement', () => 'initial_stock')).ms;
    if (cantidades.length) await this.asentar(maxMs);
    return this.vista;
  }

  /**
   * Responde como el dueño las tarjetas que abre el análisis, por tipo, y
   * devuelve cuáles salieron. Una tarjeta que no esté en `respuestas` falla.
   */
  async responder(respuestas: Record<string, (d: any) => string>): Promise<string[]> {
    const vistas: string[] = [];
    for (let i = 0; i < 20; i++) {
      const carta = (await this.decisiones()).find((d) => d.status === 'open');
      if (!carta) return vistas;
      if (!respuestas[carta.kind]) throw new Error(`Tarjeta inesperada: ${JSON.stringify(carta).slice(0, 800)}`);
      vistas.push(carta.kind);
      await this.decidir(carta.kind, respuestas[carta.kind]);
      await this.asentar();
    }
    throw new Error(`Las tarjetas no se cierran: ${vistas.join(', ')}`);
  }

  async confirmar(extra: Record<string, unknown> = {}): Promise<Respuesta> {
    await this.ver();
    const res = await this.pedir('POST', '/confirm', { revision: this.vista.revision, ...extra });
    this.tiempos.confirmar = res.ms;
    return res;
  }

  /** «Cargar» hasta que termina. */
  async cargar(extra: Record<string, unknown> = {}, maxMs?: number): Promise<any> {
    const inicio = performance.now();
    const res = await this.confirmar(extra);
    if (res.status !== 200) throw new Error(`confirmar → ${res.status} ${JSON.stringify(res.body)}`);
    const vista = await this.asentar(maxMs);
    this.tiempos.cargar = performance.now() - inicio;
    await this.detallar('cargada');
    return vista;
  }

  tabla(filtro: string | ((t: any) => boolean)): any {
    const found = this.vista.tables.find((t: any) => (typeof filtro === 'string' ? t.target === filtro : filtro(t)));
    if (!found) throw new Error(`No hay tabla ${String(filtro)} en ${JSON.stringify(this.vista.tables.map((t: any) => [t.locator, t.target, t.unsupported_kind, t.deferred_kind]))}`);
    return found;
  }

  async filas(tableId: string, consulta = ''): Promise<any[]> {
    const todas: any[] = [];
    for (let page = 1; ; page++) {
      const { data } = await this.exigir('GET', `/tables/${tableId}/rows?page=${page}&page_size=200${consulta}`);
      todas.push(...data.rows);
      if (data.rows.length < 200) return todas;
    }
  }

  async decisiones(): Promise<any[]> {
    return (await this.exigir('GET', '/decisions')).data.decisions;
  }

  async decidir(kind: string, elegir: (d: any) => string): Promise<Respuesta> {
    const carta = (await this.decisiones()).find((d) => d.kind === kind && d.status === 'open');
    if (!carta) throw new Error(`No hay tarjeta abierta ${kind}: ${JSON.stringify(await this.decisiones())}`);
    await this.ver();
    return this.exigir('PATCH', `/decisions/${carta.id}`, { revision: this.vista.revision, value: elegir(carta) });
  }

  /** Resultado de cada fila, por la misma ruta que usa la pantalla. */
  async resultados(consulta = ''): Promise<any[]> {
    const todas: any[] = [];
    for (let page = 1; ; page++) {
      const res = await this.exigir('GET', `/outcomes?page=${page}&limit=200${consulta}`);
      todas.push(...res.data);
      if (res.data.length < 200) return todas;
    }
  }
}

const RESULTADOS = ['created', 'updated', 'unchanged', 'existing', 'excluded', 'error', 'pending', 'out_of_scope', 'discarded'] as const;
export type Cifras = Partial<Record<(typeof RESULTADOS)[number], number>>;

/** Recuento completo con ceros, para comparar con cifras escritas a mano. */
export const cifras = (c: Cifras): Record<string, number> => Object.fromEntries(RESULTADOS.map((r) => [r, c[r] ?? 0]));

/**
 * El recuento de la pantalla cuadra: lo recibido es la suma de resultados, por
 * tabla y en total, y coincide con las filas que hay en `import_row_outcomes`.
 */
export async function exigirCuadre(imp: Importacion, esperado: { recibidas: number } & Cifras): Promise<void> {
  const { recibidas, ...resto } = esperado;
  const tally = imp.vista.tally;
  expect(tally).toBeTruthy();
  expect(tally.uncounted_tables).toBe(0);
  for (const t of tally.tables) {
    expect([t.locator, t.received]).toEqual([t.locator, Object.values(t.outcomes as Record<string, number>).reduce((a, b) => a + b, 0)]);
  }
  expect({ recibidas: tally.total.received, ...tally.total.outcomes }).toEqual({ recibidas, ...cifras(resto) });
  const { rows } = await imp.e.sql.query(
    `SELECT o.outcome, count(*)::int AS n FROM import_row_outcomes o JOIN import_runs r ON r.id = o.run_id WHERE r.public_id = $1 GROUP BY 1`,
    [imp.id],
  );
  expect(Object.fromEntries(rows.map((r: any) => [r.outcome, r.n]))).toEqual(Object.fromEntries(Object.entries(resto).filter(([, v]) => v)));
}

/** Lo que hay de verdad en la base, contado sin pasar por el código que se prueba. */
export class Base {
  constructor(
    readonly e: EntornoB1,
    readonly t: Tienda,
  ) {}

  async numero(sql: string, valores: unknown[] = []): Promise<number> {
    return Number(Object.values((await this.e.sql.query(sql, valores)).rows[0])[0]);
  }
  productos = (como = '%'): Promise<number> =>
    this.numero('SELECT count(*) FROM products WHERE store_id = $1 AND sku LIKE $2', [this.t.store_id, como]);
  proveedores = (): Promise<number> => this.numero('SELECT count(*) FROM suppliers WHERE store_id = $1 OR (store_id IS NULL AND organization_id = $2)', [this.t.store_id, this.t.organization_id]);
  clientes = (): Promise<number> =>
    this.numero(
      `SELECT count(DISTINCT u.id) FROM users u JOIN store_users su ON su.user_id = u.id JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
       WHERE su.store_id = $1 AND r.name = 'customer'`,
      [this.t.store_id],
    );
  /** Unidades en existencia, en toda la tienda o en una bodega. */
  existencias = (bodega?: number): Promise<number> =>
    this.numero(
      `SELECT COALESCE(sum(s.quantity_on_hand), 0) FROM stock_levels s JOIN products p ON p.id = s.product_id
       WHERE p.store_id = $1 AND ($2::int IS NULL OR s.location_id = $2)`,
      [this.t.store_id, bodega ?? null],
    );
  /** Productos que la carga dejó sin inventario: la importación, la fila y el motivo guardado con ella. */
  async sinInventario(publicId: string): Promise<{ importacion: number; fila: number; codigo: string; motivo: string | null; mensaje: string }[]> {
    const { rows } = await this.e.sql.query(
      `SELECT r.id AS importacion, s.row_number AS fila, i.aviso ->> 'code' AS codigo, i.aviso ->> 'reason' AS motivo, i.aviso ->> 'message' AS mensaje
       FROM import_runs r JOIN import_staging_rows s ON s.run_id = r.id
       CROSS JOIN LATERAL jsonb_array_elements(s.errors) AS i(aviso)
       WHERE r.public_id = $1 AND r.store_id = $2 AND i.aviso ->> 'code' = 'stock_not_loaded' ORDER BY s.row_number LIMIT 50`,
      [publicId, this.t.store_id],
    );
    return rows;
  }
  /** Asientos del inventario: cuántos, y la suma del débito. */
  async asientos(): Promise<{ n: number; total: number; descuadrados: number }> {
    const { rows } = await this.e.sql.query(
      `SELECT count(*)::int AS n, COALESCE(sum(total_debit), 0)::float8 AS total, count(*) FILTER (WHERE total_debit <> total_credit)::int AS descuadrados
       FROM accounting_entries WHERE store_id = $1`,
      [this.t.store_id],
    );
    return rows[0];
  }
  /** Los asientos salen de un evento: espera a que haya `n` (o a que pase el plazo). */
  async asentados(n: number, maxMs = 120_000): Promise<{ n: number; total: number; descuadrados: number }> {
    const limite = Date.now() + maxMs;
    for (;;) {
      const hay = await this.asientos();
      if (hay.n >= n || Date.now() > limite) return hay;
      await espera(200);
    }
  }
  /** Huella de los registros que ya existían: si algo cambia, cambia ella. */
  async huella(sql: string, valores: unknown[] = [this.t.store_id]): Promise<string> {
    return sha256(Buffer.from(JSON.stringify((await this.e.sql.query(sql, valores)).rows)));
  }
}

/**
 * Las existencias y los asientos son los de las filas que SÍ recibieron su
 * inventario, y cada producto creado sin él lo dice. Con la máquina muy cargada,
 * a una página se le puede acabar el tiempo de las existencias (13 s de sus 15):
 * el producto queda y su fila lleva `stock_not_loaded` con el motivo
 * `stock_no_time` (informe, D5; u6-33).
 * Vale para archivos con la misma cantidad y el mismo costo en cada fila.
 *
 * `avisos` mira además el aviso guardado en la fila; se pide antes de purgar,
 * que es cuando esas filas todavía existen.
 */
export async function exigirInventario(
  imp: Importacion,
  base: Base,
  o: { creados: number; cantidad: number; costo: number; avisos?: boolean },
): Promise<{ con_inventario: number; sin_inventario: number }> {
  const { rows } = await imp.e.sql.query(
    `SELECT o.failure_code AS motivo, count(*)::int AS filas, min(x.unidades)::float8 AS min, max(x.unidades)::float8 AS max
     FROM import_row_outcomes o JOIN import_runs r ON r.id = o.run_id
     CROSS JOIN LATERAL (SELECT COALESCE(sum(s.quantity_on_hand), 0) AS unidades FROM stock_levels s WHERE s.product_id = o.entity_id) x
     WHERE r.public_id = $1 AND o.outcome = 'created' AND o.entity = 'products' GROUP BY 1`,
    [imp.id],
  );
  const de = (motivo: string | null): { filas: number; min: number; max: number } | undefined => rows.find((r: any) => r.motivo === motivo);
  const con = de(null)?.filas ?? 0;
  const sin = de('stock_not_loaded')?.filas ?? 0;
  expect(con + sin).toBe(o.creados);
  if (con) expect(de(null)).toMatchObject({ min: o.cantidad, max: o.cantidad });
  if (sin) expect(de('stock_not_loaded')).toMatchObject({ min: 0, max: 0 });
  expect(await base.existencias()).toBe(con * o.cantidad);
  expect(await base.asentados(con)).toEqual({ n: con, total: con * o.cantidad * o.costo, descuadrados: 0 });
  // Lo que lee la persona: cuántos quedaron sin inventario, y por qué.
  expect(imp.vista.tally.total.created_without_stock).toBe(sin);
  const motivos = imp.vista.tally.tables.flatMap((t: any) => t.stock_reasons.map((m: any) => [m.code, m.count]));
  expect(motivos).toEqual(sin ? [['stock_no_time', sin]] : []);
  if (o.avisos) {
    const avisadas = await base.numero(
      `SELECT count(*) FROM import_staging_rows s JOIN import_runs r ON r.id = s.run_id
       WHERE r.public_id = $1 AND s.errors @> '[{"code": "stock_not_loaded", "reason": "stock_no_time"}]'`,
      [imp.id],
    );
    expect(avisadas).toBe(sin);
  }
  return { con_inventario: con, sin_inventario: sin };
}
