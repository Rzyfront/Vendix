/* eslint-disable @typescript-eslint/no-explicit-any */
import { IMPORT_ENABLED_SCOPE, type ImportEnabledScope } from 'src/domains/store/imports/contracts/import-decisions';
import { anotarEvidencia, espera, type EntornoB1, type Respuesta } from '../b1/entorno';
import { Importacion, type Archivo, type Persona, type Tienda } from '../b1/tienda';

/** Elegir qué hacer con los repetidos, deshacer y comparar con la foto: siempre por HTTP, comprobado por SQL. */

export type Eleccion = 'keep' | 'update' | 'replace' | 'create_separate';
export type Modulo = 'products' | 'customers' | 'suppliers';

export async function abrir(e: EntornoB1, t: Tienda, archivo: Archivo, quien: Persona = t.dueno): Promise<Importacion> {
  const imp = await new Importacion(e, t, quien).crear();
  await imp.subir(archivo);
  await imp.analizar();
  const abiertas = (await imp.decisiones()).filter((d) => d.status === 'open');
  if (abiertas.length) throw new Error(`Tarjetas sin responder: ${JSON.stringify(abiertas).slice(0, 800)}`);
  return imp;
}

/** Las filas repetidas de un módulo, en el orden del archivo. */
export const repetidas = async (imp: Importacion, modulo: Modulo): Promise<any[]> =>
  (await imp.filas(imp.tabla(modulo).table_id, '&match=existing')).sort((a, b) => a.row_number - b.row_number);

/** La opción de una fila, con la ruta que usa el selector de la fila. */
export async function elegirFila(imp: Importacion, modulo: Modulo, fila: any, choice: Eleccion): Promise<any> {
  await imp.ver();
  const { data } = await imp.exigir('PATCH', `/tables/${imp.tabla(modulo).table_id}/rows/${encodeURIComponent(fila.row_ref)}/existing-choice`, {
    revision: imp.vista.revision,
    choice,
  });
  await imp.ver();
  return data;
}

/** «Para todos los repetidos». */
export async function elegirTodos(imp: Importacion, modulo: Modulo, choice: Eleccion): Promise<Respuesta> {
  await imp.ver();
  const res = await imp.exigir('PATCH', `/tables/${imp.tabla(modulo).table_id}/rows/existing-choice`, { revision: imp.vista.revision, choice, match: 'existing' });
  await imp.ver();
  return res;
}

/** Le asigna un campo a una columna, como la persona en «Columnas». */
export async function asignarColumna(imp: Importacion, modulo: Modulo, encabezado: string, field: string): Promise<void> {
  const { table_id } = imp.tabla(modulo);
  const { data } = await imp.exigir('GET', `/tables/${table_id}/columns`);
  const c = (data.columns ?? data).find((x: any) => x.header === encabezado);
  if (!c || c.field) throw new Error(`Se esperaba «${encabezado}» sin campo: ${JSON.stringify(c)}`);
  await imp.ver();
  await imp.exigir('PATCH', `/tables/${table_id}/columns/${c.ref ?? c.column}`, { revision: imp.vista.revision, field });
  await imp.asentar();
}

/** Corrige celdas de una fila; las columnas se piden por el campo que cargan. */
export async function escribir(imp: Importacion, modulo: Modulo, fila: any, valores: Record<string, string>): Promise<void> {
  const tabla = imp.tabla(modulo);
  const { data } = await imp.exigir('GET', `/tables/${tabla.table_id}/columns`);
  const columnas: any[] = data.columns ?? data;
  const cells = Object.fromEntries(
    Object.entries(valores).map(([campo, valor]) => {
      const c = columnas.find((x) => x.field === campo);
      if (!c) throw new Error(`Ninguna columna carga ${campo}: ${JSON.stringify(columnas.map((x) => [x.header, x.field]))}`);
      return [c.ref ?? c.column, valor];
    }),
  );
  await imp.ver();
  await imp.exigir('PATCH', `/tables/${tabla.table_id}/rows/${encodeURIComponent(fila.row_ref)}`, { revision: imp.vista.revision, cells });
  await imp.ver();
}

export interface Deshecho {
  previa: any;
  vista: any;
}

export const previa = async (imp: Importacion, alcance: Record<string, unknown> = { scope: 'all' }): Promise<any> =>
  (await imp.exigir('POST', '/revert/preview', alcance)).data;

/** Lo que hace el diálogo: vista previa, «Deshacer» y esperar a que termine. */
export async function deshacer(imp: Importacion, alcance: Record<string, unknown> = { scope: 'all' }, maxMs = 180_000): Promise<Deshecho> {
  const antes = await previa(imp, alcance);
  const inicio = performance.now();
  const res = await imp.exigir('POST', '/revert', alcance);
  expect(res.status).toBe(202);
  const limite = Date.now() + maxMs;
  for (;;) {
    const { data } = await imp.exigir('GET', '/reverts/latest');
    // La consulta lee la importación antes que el deshacer: puede decir «terminó» y todavía `reverting`.
    if (data?.finished_at && data.run_status !== 'reverting') {
      await imp.ver();
      imp.tiempos.deshacer = performance.now() - inicio;
      return { previa: antes, vista: data };
    }
    if (Date.now() > limite) throw new Error(`El deshacer no termina: ${JSON.stringify(data)}`);
    await espera(100);
  }
}

/**
 * Cómo está la tienda, leído de la base sin pasar por el código que se prueba.
 * Quedan fuera solo las marcas de «última modificación» y lo que ya está en
 * cero: una existencia de 0 unidades y ninguna existencia son lo mismo para la
 * tienda. Lo archivado no se ve en ninguna lista, y su inventario se exige
 * aparte en cero.
 */
const SECCIONES: Record<string, string> = {
  productos: `
    SELECT p.sku AS clave, to_jsonb(p) - 'updated_at' || jsonb_build_object(
      'variantes', (SELECT jsonb_agg(to_jsonb(v) - 'updated_at' ORDER BY v.id) FROM product_variants v WHERE v.product_id = p.id),
      'categorias', (SELECT jsonb_agg(c.category_id ORDER BY c.category_id) FROM product_categories c WHERE c.product_id = p.id),
      'impuestos', (SELECT jsonb_agg(x.tax_category_id ORDER BY x.tax_category_id) FROM product_tax_assignments x WHERE x.product_id = p.id)
    ) AS dato FROM products p WHERE p.store_id = $1 AND p.state <> 'archived' ORDER BY p.id`,
  existencias: `
    SELECT concat_ws(' ', p.sku, v.sku, s.location_id) AS clave,
      jsonb_build_object('hay', s.quantity_on_hand, 'reservado', s.quantity_reserved, 'disponible', s.quantity_available, 'costo', s.cost_per_unit) AS dato
    FROM stock_levels s JOIN products p ON p.id = s.product_id LEFT JOIN product_variants v ON v.id = s.product_variant_id
    WHERE p.store_id = $1 AND (s.quantity_on_hand <> 0 OR s.quantity_reserved <> 0 OR s.quantity_available <> 0) ORDER BY 1`,
  costos: `
    SELECT concat_ws(' ', p.sku, v.sku, c.location_id, c.unit_cost::text) AS clave, to_jsonb(sum(c.quantity_remaining)) AS dato
    FROM inventory_cost_layers c JOIN products p ON p.id = c.product_id LEFT JOIN product_variants v ON v.id = c.product_variant_id
    WHERE p.store_id = $1 AND c.quantity_remaining <> 0 GROUP BY 1 ORDER BY 1`,
  contabilidad: `
    SELECT a.code AS clave, to_jsonb(sum(l.debit_amount - l.credit_amount)) AS dato
    FROM accounting_entry_lines l JOIN accounting_entries x ON x.id = l.entry_id JOIN chart_of_accounts a ON a.id = l.account_id
    WHERE x.store_id = $1 AND x.status IN ('posted', 'voided') GROUP BY 1 HAVING sum(l.debit_amount - l.credit_amount) <> 0 ORDER BY 1`,
  clientes: `
    SELECT u.document_number AS clave, to_jsonb(u) - 'updated_at' || jsonb_build_object(
      'en_la_tienda', to_jsonb(su) - 'updated_at',
      'roles', (SELECT jsonb_agg(ur.role_id ORDER BY ur.role_id) FROM user_roles ur WHERE ur.user_id = u.id),
      'direcciones', (SELECT jsonb_agg(to_jsonb(a) - 'updated_at' ORDER BY a.id) FROM addresses a WHERE a.user_id = u.id)
    ) AS dato FROM users u JOIN store_users su ON su.user_id = u.id
    WHERE su.store_id = $1 AND u.state <> 'archived'
      AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND r.name = 'customer') ORDER BY u.id`,
  proveedores: `
    SELECT s.code AS clave, to_jsonb(s) - 'updated_at' || jsonb_build_object('direccion', (SELECT to_jsonb(a) - 'updated_at' FROM addresses a WHERE a.id = s.address_id)) AS dato
    FROM suppliers s WHERE s.store_id = $1 AND s.state <> 'archived' ORDER BY s.id`,
  // Aparte de su vínculo con el producto: una que quede huérfana al deshacer sale aquí.
  categorias: `SELECT slug AS clave, to_jsonb(c) AS dato FROM categories c WHERE store_id = $1 AND state <> 'archived' ORDER BY id`,
  marcas: `SELECT slug AS clave, to_jsonb(b) - 'updated_at' AS dato FROM brands b WHERE store_id = $1 AND state <> 'archived' ORDER BY id`,
};

export type Foto = Record<string, Record<string, any>>;

/** `{ sección: { clave: registro completo } }`: un cambio sale en el caso con su registro y su campo. */
export async function foto(e: EntornoB1, t: Tienda): Promise<Foto> {
  const r: Foto = {};
  for (const [seccion, sql] of Object.entries(SECCIONES)) {
    const { rows } = await e.sql.query(sql, [t.store_id]);
    r[seccion] = Object.fromEntries(rows.map((x: any) => [String(x.clave), x.dato]));
    if (Object.keys(r[seccion]).length !== rows.length) throw new Error(`Claves repetidas en la foto de ${seccion}`);
  }
  return r;
}

/** Cuántos registros trae cada sección: una foto vacía nunca cambiaría. */
export const tamano = (f: Foto): Record<string, number> => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Object.keys(v).length]));

/** Ningún producto archivado conserva unidades ni costo. */
export async function exigirArchivadosEnCero(e: EntornoB1, t: Tienda): Promise<void> {
  const { rows } = await e.sql.query(
    `SELECT p.sku, COALESCE((SELECT sum(quantity_on_hand) FROM stock_levels WHERE product_id = p.id), 0)::int AS hay,
       COALESCE((SELECT sum(quantity_remaining) FROM inventory_cost_layers WHERE product_id = p.id), 0)::int AS capas
     FROM products p WHERE p.store_id = $1 AND p.state = 'archived'`,
    [t.store_id],
  );
  expect(rows.filter((r: any) => r.hay !== 0 || r.capas !== 0)).toEqual([]);
}

/** Los asientos nacen de un evento: espera a que la tienda deje de recibir asientos nuevos. */
export async function quieta(e: EntornoB1, t: Tienda, lapsoMs = 1_500, maxMs = 60_000): Promise<void> {
  const cuantos = async () => (await e.sql.query('SELECT count(*)::int AS n FROM accounting_entries WHERE store_id = $1', [t.store_id])).rows[0].n;
  const limite = Date.now() + maxMs;
  let antes = await cuantos();
  let desde = Date.now();
  while (Date.now() - desde < lapsoMs) {
    if (Date.now() > limite) throw new Error('La contabilidad no se queda quieta');
    await espera(150);
    const ahora = await cuantos();
    if (ahora !== antes) [antes, desde] = [ahora, Date.now()];
  }
}

/** Saldo de cada cuenta que cambió entre dos fotos: `{ código: débito − crédito }`. */
export function movimientoContable(antes: Foto, despues: Foto): Record<string, number> {
  const r: Record<string, number> = {};
  for (const c of new Set([...Object.keys(antes.contabilidad), ...Object.keys(despues.contabilidad)])) {
    const d = Number(despues.contabilidad[c] ?? 0) - Number(antes.contabilidad[c] ?? 0);
    if (d) r[c] = d;
  }
  return r;
}

/**
 * La foto que debe quedar al deshacer cuando algo ya se usó: lo usado, tal como
 * estaba al pedir deshacer; todo lo demás, como antes de importar. La
 * contabilidad va aparte (`asientosDelInventario`): es de la tienda, no del registro.
 */
export function fotoMixta(antes: Foto, alDeshacer: Foto, usados: string[]): Foto {
  const usado = (clave: string) => usados.includes(clave.split(' ')[0]);
  const elegir = (f: Record<string, any>, cual: boolean) => Object.entries(f).filter(([k]) => usado(k) === cual);
  return Object.fromEntries(
    Object.keys(antes).filter((s) => s !== 'contabilidad').map((s) => [s, Object.fromEntries([...elegir(antes[s], false), ...elegir(alDeshacer[s], true)])]),
  );
}
export const sinContabilidad = ({ contabilidad: _c, ...resto }: Foto): Foto => resto;

/** El asiento de cada ajuste de inventario de una importación, y las reversiones que tiene. */
export async function asientosDelInventario(e: EntornoB1, imp: Importacion): Promise<{ sku: string; valor: number; estado: string; reversiones: number[] }[]> {
  const { rows } = await e.sql.query(
    `SELECT p.sku, x.total_debit::float8 AS valor, x.status AS estado,
       COALESCE((SELECT jsonb_agg(v.total_debit ORDER BY v.id) FROM accounting_entries v WHERE v.reversal_of_entry_id = x.id), '[]') AS reversiones
     FROM import_run_items i JOIN import_runs r ON r.id = i.run_id
     JOIN inventory_adjustments a ON a.id = i.entity_id JOIN products p ON p.id = a.product_id
     JOIN accounting_entries x ON x.source_type = 'inventory.adjusted' AND x.source_id = a.id AND x.store_id = r.store_id
     WHERE r.public_id = $1 AND i.entity = 'inventory_adjustments' ORDER BY p.sku`,
    [imp.id],
  );
  return rows;
}

/** Carga con otro alcance encendido y devuelve el real al terminar. */
export async function conAlcance<T>(parche: Partial<ImportEnabledScope>, fn: () => Promise<T>): Promise<T> {
  const alcance = IMPORT_ENABLED_SCOPE as unknown as Record<string, unknown>;
  const antes = { ...alcance };
  Object.assign(alcance, parche);
  try {
    return await fn();
  } finally {
    Object.assign(alcance, antes);
  }
}

/** Deja la tienda lista para vender en el punto de venta: efectivo y sin exigir cliente. */
export async function habilitarVentas(e: EntornoB1, t: Tienda): Promise<number> {
  await e.sql.query(
    `INSERT INTO store_settings (store_id, settings) VALUES ($1, $2)
     ON CONFLICT (store_id) DO UPDATE SET settings = COALESCE(store_settings.settings, '{}'::jsonb) || EXCLUDED.settings`,
    [t.store_id, JSON.stringify({ pos: { allow_anonymous_sales: true }, checkout: { require_customer_data: false } })],
  );
  const { rows } = await e.sql.query(
    `INSERT INTO store_payment_methods (store_id, system_payment_method_id, state)
     SELECT $1, id, 'enabled' FROM system_payment_methods WHERE name = 'cash' RETURNING id`,
    [t.store_id],
  );
  return rows[0].id;
}

/** Una venta de mostrador de verdad, cobrada en efectivo y entregada. */
export function vender(
  e: EntornoB1,
  t: Tienda,
  o: { metodo: number; product_id: number; product_variant_id?: number; nombre: string; cantidad: number; precio: number; customer_id?: number },
): Promise<Respuesta> {
  const total = o.cantidad * o.precio;
  return e.llamar('POST', 'store/payments/pos', {
    token: t.dueno.token,
    json: {
      ...(o.customer_id ? { customer_id: o.customer_id } : { customer_alias: 'Mostrador' }),
      items: [
        {
          product_id: o.product_id,
          ...(o.product_variant_id ? { product_variant_id: o.product_variant_id } : {}),
          product_name: o.nombre,
          quantity: o.cantidad,
          unit_price: o.precio,
          total_price: total,
        },
      ],
      subtotal: total,
      tax_amount: 0,
      total_amount: total,
      currency: 'COP',
      requires_payment: true,
      payment_form: '1',
      delivery_type: 'direct_delivery',
      store_payment_method_id: o.metodo,
      amount_received: total,
    },
  });
}

/** Lo que se guarda no lleva contraseñas, aunque sean inventadas. */
const sinClaves = (dato: unknown): any => JSON.parse(JSON.stringify(dato, (k, v) => (k === 'password' ? undefined : typeof v === 'bigint' ? v.toString() : v)));

export function anotar(caso: string, imp: Importacion | null, extra: Record<string, unknown> = {}): void {
  anotarEvidencia(caso, {
    ...(imp ? { estado: imp.vista.status, recuento: imp.vista.tally?.total, ms: Object.fromEntries(Object.entries(imp.tiempos).map(([k, v]) => [k, Math.round(v)])) } : {}),
    ...sinClaves(extra),
  });
}
