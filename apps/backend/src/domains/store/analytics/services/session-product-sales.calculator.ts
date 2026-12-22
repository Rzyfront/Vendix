import { Prisma } from '@prisma/client';
import { resolveOrderLineTaxTotal } from '../../taxes/utils/final-price.util';
import { REOPENED_EMPTIED_ORDER_KEY } from '../../orders/shared/emptied-order.util';

/**
 * QUI-1288 · Productos vendidos por sesión de caja.
 *
 * ÚNICO cálculo de «qué productos salieron en una o varias sesiones de caja».
 * Lo consumen el detalle de la sesión (pantalla y Excel), el reporte «Por
 * Producto» filtrado por Caja/Sesión y el resumen opcional del cierre impreso:
 * por eso las cifras coinciden en los tres sitios.
 *
 * Qué orden pertenece a una sesión (la venta cuenta UNA sola vez):
 *  1. Venta a crédito (`payment_form = '2'`) con sesión de origen → la sesión
 *     donde se registró (`orders.origin_cash_session_id`). Los abonos
 *     posteriores no la vuelven a contar.
 *  2. Si no, la sesión de su PRIMER movimiento `sale` (sin anticipos de
 *     servicio): la misma regla del cierre de caja. Cubre venta inmediata,
 *     pago dividido entre métodos y la mesa cobrada en otra caja.
 *  3. Sin movimiento `sale` (p. ej. cobro no efectivo sin seguimiento en caja),
 *     la sesión de origen solo si la venta quedó cerrada (entregada,
 *     finalizada o reembolsada). Una cuenta abierta sin cobrar no es venta.
 *  4. Lo demás (ventas viejas sin sesión) no se atribuye: no se inventa.
 * Borradores y anuladas (`draft`, `cancelled`) nunca cuentan.
 *
 * QUI-1311 · Orden vaciada que se volvió a usar: las reglas anteriores miran
 * solo los cobros de la venta actual. Los productos de la venta ya devuelta se
 * quedan en la sesión donde se cobraron por primera vez.
 *
 * Devoluciones: cuentan en la sesión donde se hicieron, con la regla del
 * cierre (`refunds.cash_session_id`, el movimiento `refund:<id>` de la sesión
 * o, en reembolsos legados sin sesión, la ventana y el cajero de la sesión).
 * Las adiciones ya van dentro del precio de su línea; las propinas viven en la
 * orden, no en las líneas, así que no cuentan como producto.
 *
 * Toda consulta lleva `store_id` explícito (cliente sin scope): el aislamiento
 * por tienda no depende del contexto implícito. Las listas de ids viajan como
 * UN solo parámetro (`= ANY($n::int[])`): un período largo con miles de
 * órdenes no topa el límite de parámetros del protocolo de Postgres.
 */

export interface SessionProductSalesDb {
  $queryRaw<T = unknown>(
    query: TemplateStringsArray | Prisma.Sql,
    ...values: unknown[]
  ): Prisma.PrismaPromise<T>;
}

export interface SessionProductSalesFilter {
  store_id: number;
  session_ids: number[];
  /** Vendedor de la orden (`seller_user_id`, o quien la creó si no hay). */
  seller_user_ids?: number[];
}

export interface SessionProductSalesRow {
  /** Clave estable: producto + variante + unidad. */
  row_key: string;
  product_id: number | null;
  product_variant_id: number | null;
  product_name: string;
  variant_name: string | null;
  sku: string | null;
  /** Unidad de medida de los productos por peso (`kg`, `g`, `lb`…); null = unidades. */
  unit: string | null;
  sold_quantity: number;
  returned_quantity: number;
  net_quantity: number;
  /** Base antes de descuento, ventas menos devoluciones. */
  gross_amount: number;
  discount_amount: number;
  tax_amount: number;
  /** Bruto − descuentos + impuestos, ventas menos devoluciones. */
  net_amount: number;
  /** Lo vendido (con impuestos, tras descuentos), sin restar devoluciones. */
  sold_amount: number;
  /** Lo devuelto (con impuestos). */
  returned_amount: number;
}

export interface SessionProductSalesTotals {
  /**
   * true si las filas mezclan unidades (und con kg, g…): las cantidades
   * totales no se pueden sumar con sentido y no se muestran.
   */
  mixed_units: boolean;
  sold_quantity: number;
  returned_quantity: number;
  net_quantity: number;
  gross_amount: number;
  discount_amount: number;
  tax_amount: number;
  net_amount: number;
  sold_amount: number;
  returned_amount: number;
}

export type SessionProductReconciliationKind =
  /** Ventas a crédito o sin movimiento de caja registradas aquí: el cierre no las suma. */
  | 'registered_here_not_collected'
  /** Cobros de esta sesión de ventas registradas en otra (abonos a crédito). */
  | 'collected_here_registered_elsewhere'
  /** Ventas reembolsadas por completo: el cierre las saca de ventas, aquí se ven vendidas y devueltas. */
  | 'fully_refunded_orders'
  /**
   * Ventas con anticipo de servicio cobrado en otra sesión: el cierre de caja
   * no las cuenta en ninguna sesión; aquí cuentan en la del cobro final.
   */
  | 'service_deposit_orders'
  /** Redondeos o líneas devueltas antes de entregar. */
  | 'other';

export interface SessionProductReconciliation {
  /** Ventas del cierre sin envíos ni propinas: Σ (subtotal − descuento + impuesto). */
  close_sales_amount: number;
  /** Σ `sold_amount` de los productos. */
  products_sold_amount: number;
  difference: number;
  matches: boolean;
  causes: { kind: SessionProductReconciliationKind; count: number; amount: number }[];
}

export interface SessionProductSalesResult {
  rows: SessionProductSalesRow[];
  totals: SessionProductSalesTotals;
  orders_count: number;
  reconciliation: SessionProductReconciliation;
}

export type SessionProductSort =
  | 'quantity_desc'
  | 'quantity_asc'
  | 'amount_desc'
  | 'amount_asc';

const VOID_STATES = new Set(['draft', 'cancelled']);
const CLOSED_SALE_STATES = new Set(['delivered', 'finished', 'refunded']);
const REFUND_STATES = ['approved', 'processing', 'completed'];
const CREDIT_PAYMENT_FORM = '2';
const SERVICE_DEPOSIT_SOURCE = 'service_deposit';

const cents = (v: unknown): number => Math.round(Number(v ?? 0) * 100);
const fromCents = (c: number): number => Math.round(c) / 100;
/** Cantidades con 3 decimales (gramos): evita arrastrar floats. */
const milli = (v: number): number => Math.round(v * 1000);
const fromMilli = (m: number): number => Math.round(m) / 1000;

interface AttributionRow {
  order_id: number;
  state: string;
  payment_form: string | null;
  origin_cash_session_id: number | null;
  first_sale_session_id: number | null;
  /**
   * Sesión cuyo cierre cuenta la orden, con la regla de `getCloseReport`: la
   * del primer movimiento `sale` (anticipos incluidos) si en ella hay un
   * cobro que no es anticipo. Null si ningún cierre la cuenta.
   */
  close_session_id: number | null;
  /**
   * Orden vaciada que se volvió a usar: sesión del primer cobro de lo que ya
   * se devolvió. Null en las demás.
   */
  previous_sale_session_id?: number | null;
  seller_id: number | null;
  subtotal_amount: Prisma.Decimal | null;
  discount_amount: Prisma.Decimal | null;
  tax_amount: Prisma.Decimal | null;
}

interface LineRow {
  order_item_id: number;
  order_id: number;
  product_id: number | null;
  product_variant_id: number | null;
  line_name: string;
  line_sku: string | null;
  product_name: string | null;
  product_sku: string | null;
  variant_name: string | null;
  variant_sku: string | null;
  quantity: number;
  weight: Prisma.Decimal | null;
  weight_unit: string | null;
  total_price: Prisma.Decimal;
  discount_amount: Prisma.Decimal | null;
  tax_amount_item: Prisma.Decimal | null;
  price_unit_quantity: number | null;
  taxes: Prisma.Decimal | null;
  cancelled: boolean;
  /** Línea de una venta anterior de la orden, ya devuelta. */
  previous_sale?: boolean;
  refunded_valid_qty: number | null;
}

interface RefundLineRow extends LineRow {
  refund_id: number;
  refund_quantity: number;
  refund_amount: Prisma.Decimal | null;
  refund_tax: Prisma.Decimal | null;
  refund_discount: Prisma.Decimal | null;
  seller_id: number | null;
}

interface SessionRow {
  id: number;
  opened_at: Date;
  closed_at: Date | null;
  opened_by: number;
  closed_by: number | null;
}

interface RefundRow {
  id: number;
  cash_session_id: number | null;
  processed_at: Date | null;
  processed_by_user_id: number | null;
}

/**
 * Sesión a la que se atribuye una orden (reglas 1-4 de la cabecera), o null.
 * Exportada para las pruebas de reglas sin base de datos.
 */
export function attributeOrderToSession(o: {
  state: string;
  payment_form: string | null;
  origin_cash_session_id: number | null;
  first_sale_session_id: number | null;
}): number | null {
  if (VOID_STATES.has(o.state)) return null;
  if (o.payment_form === CREDIT_PAYMENT_FORM && o.origin_cash_session_id != null) {
    return o.origin_cash_session_id;
  }
  if (o.first_sale_session_id != null) return o.first_sale_session_id;
  if (o.origin_cash_session_id != null && CLOSED_SALE_STATES.has(o.state)) {
    return o.origin_cash_session_id;
  }
  return null;
}

/** Medida de la línea: peso para los productos por peso, unidades si no. */
function lineMeasure(l: Pick<LineRow, 'quantity' | 'weight' | 'weight_unit'>): {
  measure: number;
  unit: string | null;
} {
  const weight = Number(l.weight ?? 0);
  if (weight > 0) return { measure: weight, unit: l.weight_unit || 'kg' };
  return { measure: Number(l.quantity ?? 0), unit: null };
}

/** Impuesto de la línea con el helper canónico (filas de impuesto o escalar × unidades). */
function lineTaxCents(l: LineRow): number {
  return cents(
    resolveOrderLineTaxTotal({
      quantity: l.quantity,
      weight: l.weight,
      price_unit_quantity: l.price_unit_quantity,
      tax_amount_item: l.tax_amount_item,
      order_item_taxes: l.taxes != null ? [{ tax_amount: l.taxes }] : null,
    }),
  );
}

interface Bucket {
  row_key: string;
  product_id: number | null;
  product_variant_id: number | null;
  product_name: string;
  variant_name: string | null;
  sku: string | null;
  unit: string | null;
  sold_m: number;
  returned_m: number;
  sold_gross: number;
  sold_discount: number;
  sold_tax: number;
  ret_gross: number;
  ret_discount: number;
  ret_tax: number;
  ret_net: number;
}

function bucketFor(map: Map<string, Bucket>, l: LineRow): Bucket {
  const { unit } = lineMeasure(l);
  const productPart = l.product_id != null ? `p${l.product_id}` : `n:${l.line_name}`;
  const key = `${productPart}|${l.product_variant_id ?? ''}|${unit ?? ''}`;
  let b = map.get(key);
  if (!b) {
    b = {
      row_key: key,
      product_id: l.product_id,
      product_variant_id: l.product_variant_id,
      product_name: l.product_name || l.line_name,
      variant_name: l.product_variant_id != null ? l.variant_name : null,
      sku: (l.product_variant_id != null ? l.variant_sku : l.product_sku) || l.line_sku || null,
      unit,
      sold_m: 0,
      returned_m: 0,
      sold_gross: 0,
      sold_discount: 0,
      sold_tax: 0,
      ret_gross: 0,
      ret_discount: 0,
      ret_tax: 0,
      ret_net: 0,
    };
    map.set(key, b);
  }
  return b;
}

function toRow(b: Bucket): SessionProductSalesRow {
  const sold_amount = b.sold_gross - b.sold_discount + b.sold_tax;
  return {
    row_key: b.row_key,
    product_id: b.product_id,
    product_variant_id: b.product_variant_id,
    product_name: b.product_name,
    variant_name: b.variant_name,
    sku: b.sku,
    unit: b.unit,
    sold_quantity: fromMilli(b.sold_m),
    returned_quantity: fromMilli(b.returned_m),
    net_quantity: fromMilli(b.sold_m - b.returned_m),
    gross_amount: fromCents(b.sold_gross - b.ret_gross),
    discount_amount: fromCents(b.sold_discount - b.ret_discount),
    tax_amount: fromCents(b.sold_tax - b.ret_tax),
    net_amount: fromCents(sold_amount - b.ret_net),
    sold_amount: fromCents(sold_amount),
    returned_amount: fromCents(b.ret_net),
  };
}

export function sumSessionProductRows(
  rows: SessionProductSalesRow[],
): SessionProductSalesTotals {
  const units = new Set(rows.map((r) => r.unit ?? ''));
  const t = {
    sold_quantity: 0,
    returned_quantity: 0,
    net_quantity: 0,
    gross_amount: 0,
    discount_amount: 0,
    tax_amount: 0,
    net_amount: 0,
    sold_amount: 0,
    returned_amount: 0,
  };
  for (const r of rows) {
    t.sold_quantity += milli(r.sold_quantity);
    t.returned_quantity += milli(r.returned_quantity);
    t.net_quantity += milli(r.net_quantity);
    t.gross_amount += cents(r.gross_amount);
    t.discount_amount += cents(r.discount_amount);
    t.tax_amount += cents(r.tax_amount);
    t.net_amount += cents(r.net_amount);
    t.sold_amount += cents(r.sold_amount);
    t.returned_amount += cents(r.returned_amount);
  }
  return {
    mixed_units: units.size > 1,
    sold_quantity: fromMilli(t.sold_quantity),
    returned_quantity: fromMilli(t.returned_quantity),
    net_quantity: fromMilli(t.net_quantity),
    gross_amount: fromCents(t.gross_amount),
    discount_amount: fromCents(t.discount_amount),
    tax_amount: fromCents(t.tax_amount),
    net_amount: fromCents(t.net_amount),
    sold_amount: fromCents(t.sold_amount),
    returned_amount: fromCents(t.returned_amount),
  };
}

/**
 * Búsqueda (nombre, variante o SKU, sin distinguir mayúsculas ni tildes) y
 * orden por cantidad neta o monto neto. La usan la pantalla y el Excel.
 */
export function filterSortSessionProductRows(
  rows: SessionProductSalesRow[],
  opts: { search?: string | null; sort?: SessionProductSort | null } = {},
): SessionProductSalesRow[] {
  const norm = (s: string | null | undefined): string =>
    (s ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  const q = norm(opts.search?.trim());
  const filtered = q
    ? rows.filter(
        (r) =>
          norm(r.product_name).includes(q) ||
          norm(r.variant_name).includes(q) ||
          norm(r.sku).includes(q),
      )
    : [...rows];
  const sort = opts.sort ?? 'amount_desc';
  const field = sort.startsWith('quantity') ? 'net_quantity' : 'net_amount';
  const dir = sort.endsWith('asc') ? 1 : -1;
  return filtered.sort(
    (a, b) =>
      dir * (a[field] - b[field]) ||
      a.product_name.localeCompare(b.product_name, 'es'),
  );
}

const EMPTY_RESULT = (): SessionProductSalesResult => ({
  rows: [],
  totals: sumSessionProductRows([]),
  orders_count: 0,
  reconciliation: {
    close_sales_amount: 0,
    products_sold_amount: 0,
    difference: 0,
    matches: true,
    causes: [],
  },
});

export async function computeSessionProductSales(
  db: SessionProductSalesDb,
  filter: SessionProductSalesFilter,
): Promise<SessionProductSalesResult> {
  const store_id = filter.store_id;
  const session_ids = [...new Set(filter.session_ids)].filter((n) =>
    Number.isInteger(n),
  );
  if (!Number.isInteger(store_id) || session_ids.length === 0) {
    return EMPTY_RESULT();
  }
  const sessionSet = new Set(session_ids);
  // Un solo parámetro `int[]`, sin importar cuántas sesiones u órdenes haya.
  const sessionsArr = Prisma.sql`ANY(${session_ids}::int[])`;

  // --- 1. Órdenes candidatas y su atribución ---
  const attribution = await db.$queryRaw<AttributionRow[]>`
    WITH cand AS (
      SELECT o.id FROM orders o
      WHERE o.store_id = ${store_id}
        AND o.origin_cash_session_id = ${sessionsArr}
      UNION
      SELECT m.order_id FROM cash_register_movements m
      WHERE m.store_id = ${store_id}
        AND m.session_id = ${sessionsArr}
        AND m.type = 'sale'
        AND m.order_id IS NOT NULL
        AND m.source_type IS DISTINCT FROM ${SERVICE_DEPOSIT_SOURCE}
    ),
    ro AS (
      -- Inicio de la venta actual, en UTC sin zona como las demás fechas.
      SELECT oe.order_id, MAX(oe.created_at) AT TIME ZONE 'UTC' AS sale_start
      FROM order_events oe
      JOIN cand c ON c.id = oe.order_id
      WHERE oe.event_type = 'state_changed'
        AND oe.payload->>${REOPENED_EMPTIED_ORDER_KEY} = 'true'
      GROUP BY oe.order_id
    ),
    ps AS (
      SELECT DISTINCT ON (m.order_id) m.order_id, m.session_id
      FROM cash_register_movements m
      JOIN ro ON ro.order_id = m.order_id AND m.created_at < ro.sale_start
      WHERE m.store_id = ${store_id}
        AND m.type = 'sale'
        AND m.source_type IS DISTINCT FROM ${SERVICE_DEPOSIT_SOURCE}
      ORDER BY m.order_id, m.created_at ASC, m.id ASC
    ),
    fs AS (
      SELECT DISTINCT ON (m.order_id) m.order_id, m.session_id
      FROM cash_register_movements m
      JOIN cand c ON c.id = m.order_id
      LEFT JOIN ro ON ro.order_id = m.order_id
      WHERE m.store_id = ${store_id}
        AND m.type = 'sale'
        AND (ro.sale_start IS NULL OR m.created_at >= ro.sale_start)
        AND m.source_type IS DISTINCT FROM ${SERVICE_DEPOSIT_SOURCE}
      ORDER BY m.order_id, m.created_at ASC, m.id ASC
    ),
    fa AS (
      -- Regla del cierre (getCloseReport): primer movimiento sale con
      -- anticipos incluidos; la orden entra en ese cierre solo si allí hay un
      -- cobro que no es anticipo.
      SELECT DISTINCT ON (m.order_id) m.order_id, m.session_id
      FROM cash_register_movements m
      JOIN cand c ON c.id = m.order_id
      LEFT JOIN ro ON ro.order_id = m.order_id
      WHERE m.store_id = ${store_id}
        AND m.type = 'sale'
        AND (ro.sale_start IS NULL OR m.created_at >= ro.sale_start)
      ORDER BY m.order_id, m.created_at ASC, m.id ASC
    )
    SELECT o.id AS order_id,
           o.state::text AS state,
           o.payment_form,
           o.origin_cash_session_id,
           fs.session_id AS first_sale_session_id,
           CASE WHEN EXISTS (
             SELECT 1 FROM cash_register_movements m2
             WHERE m2.store_id = ${store_id}
               AND m2.order_id = o.id
               AND m2.session_id = fa.session_id
               AND m2.type = 'sale'
               AND m2.source_type IS DISTINCT FROM ${SERVICE_DEPOSIT_SOURCE}
               AND (ro.sale_start IS NULL OR m2.created_at >= ro.sale_start)
           ) THEN fa.session_id END AS close_session_id,
           ps.session_id AS previous_sale_session_id,
           COALESCE(o.seller_user_id, o.created_by_user_id) AS seller_id,
           o.subtotal_amount,
           o.discount_amount,
           o.tax_amount
    FROM orders o
    JOIN cand c ON c.id = o.id
    LEFT JOIN fs ON fs.order_id = o.id
    LEFT JOIN fa ON fa.order_id = o.id
    LEFT JOIN ro ON ro.order_id = o.id
    LEFT JOIN ps ON ps.order_id = o.id
    WHERE o.store_id = ${store_id}
  `;

  const sellers = filter.seller_user_ids?.length
    ? new Set(filter.seller_user_ids)
    : null;
  const sellerOk = (o: AttributionRow) =>
    !sellers || (o.seller_id != null && sellers.has(o.seller_id));

  const counted = attribution.filter((o) => {
    const s = attributeOrderToSession(o);
    return s != null && sessionSet.has(s) && sellerOk(o);
  });
  const countedIds = new Set(counted.map((o) => o.order_id));
  const previousIds = new Set(
    attribution
      .filter(
        (o) =>
          o.previous_sale_session_id != null &&
          sessionSet.has(o.previous_sale_session_id) &&
          !VOID_STATES.has(o.state) &&
          sellerOk(o),
      )
      .map((o) => o.order_id),
  );
  const soldIds = new Set([...countedIds, ...previousIds]);

  // --- 2. Líneas vendidas ---
  const buckets = new Map<string, Bucket>();
  const lineSelect = Prisma.sql`
    oi.id AS order_item_id,
    oi.order_id,
    oi.product_id,
    oi.product_variant_id,
    oi.product_name AS line_name,
    oi.variant_sku AS line_sku,
    p.name AS product_name,
    p.sku AS product_sku,
    pv.name AS variant_name,
    pv.sku AS variant_sku,
    oi.quantity,
    oi.weight,
    oi.weight_unit,
    oi.total_price,
    oi.discount_amount,
    oi.tax_amount_item,
    oi.price_unit_quantity,
    (SELECT SUM(t.tax_amount) FROM order_item_taxes t WHERE t.order_item_id = oi.id) AS taxes,
    (oi.cancelled_at IS NOT NULL) AS cancelled,
    -- Solo las líneas canceladas lo usan: CASE evita la subconsulta en las demás.
    CASE WHEN oi.cancelled_at IS NOT NULL THEN
      (SELECT SUM(ri.quantity)::int FROM refund_items ri
         JOIN refunds r ON r.id = ri.refund_id
        WHERE ri.order_item_id = oi.id
          AND r.state::text IN (${Prisma.join(REFUND_STATES)}))
    END AS refunded_valid_qty
  `;
  const lines = soldIds.size
    ? await db.$queryRaw<LineRow[]>`
        SELECT ${lineSelect},
               EXISTS (
                 SELECT 1 FROM order_events oe
                 WHERE oe.order_id = oi.order_id
                   AND oe.event_type = 'state_changed'
                   AND oe.payload->>${REOPENED_EMPTIED_ORDER_KEY} = 'true'
                   AND oe.created_at > oi.created_at AT TIME ZONE 'UTC'
               ) AS previous_sale
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        LEFT JOIN products p ON p.id = oi.product_id
        LEFT JOIN product_variants pv ON pv.id = oi.product_variant_id
        WHERE o.store_id = ${store_id}
          AND oi.order_id = ANY(${[...soldIds]}::int[])
      `
    : [];

  const previousSold = new Map<number, number>();
  for (const l of lines) {
    if (!(l.previous_sale ? previousIds : countedIds).has(l.order_id)) continue;
    const qty = Number(l.quantity ?? 0);
    if (qty <= 0) continue;
    // Una línea cancelada solo cuenta si se cobró y se devolvió (reembolso
    // antes de entregar): entra como vendida y como devuelta, neto 0. Una
    // línea cancelada sin reembolso nunca se vendió.
    const eff = l.cancelled ? Math.min(Number(l.refunded_valid_qty ?? 0), qty) : qty;
    if (eff <= 0) continue;
    const ratio = eff / qty;
    const { measure } = lineMeasure(l);
    const b = bucketFor(buckets, l);
    const gross = Math.round(cents(l.total_price) * ratio);
    const discount = Math.round(cents(l.discount_amount) * ratio);
    const tax = Math.round(lineTaxCents(l) * ratio);
    b.sold_m += milli(measure * ratio);
    b.sold_gross += gross;
    b.sold_discount += discount;
    b.sold_tax += tax;
    if (l.previous_sale) {
      previousSold.set(
        l.order_id,
        (previousSold.get(l.order_id) ?? 0) + gross - discount + tax,
      );
    }
  }

  // --- 3. Devoluciones hechas en las sesiones ---
  const sessions = await db.$queryRaw<SessionRow[]>`
    SELECT id, opened_at, closed_at, opened_by, closed_by
    FROM cash_register_sessions
    WHERE store_id = ${store_id} AND id = ${sessionsArr}
    ORDER BY opened_at ASC, id ASC
  `;
  const linkedMovs = await db.$queryRaw<{ session_id: number; reference: string }[]>`
    SELECT session_id, reference FROM cash_register_movements
    WHERE store_id = ${store_id}
      AND session_id = ${sessionsArr}
      AND type = 'refund'
      AND reference LIKE 'refund:%'
  `;
  const linked = new Map<number, number>();
  for (const m of linkedMovs) {
    const id = Number(m.reference.slice('refund:'.length));
    if (Number.isInteger(id) && !linked.has(id)) linked.set(id, m.session_id);
  }
  const now = new Date();
  const cashierIds = [
    ...new Set(
      sessions.flatMap((s) => [s.opened_by, s.closed_by]).filter((v): v is number => v != null),
    ),
  ];
  const minOpen = sessions.length ? sessions[0].opened_at : now;
  const maxClose = sessions.reduce<Date>(
    (acc, s) => {
      const end = s.closed_at ?? now;
      return end > acc ? end : acc;
    },
    minOpen,
  );
  const linkedIds = [...linked.keys()];
  const refunds = sessions.length
    ? await db.$queryRaw<RefundRow[]>`
        SELECT r.id, r.cash_session_id, r.processed_at, r.processed_by_user_id
        FROM refunds r
        JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ${store_id}
          AND o.state::text <> 'cancelled'
          AND r.state::text IN (${Prisma.join(REFUND_STATES)})
          AND (
            r.cash_session_id = ${sessionsArr}
            ${linkedIds.length ? Prisma.sql`OR r.id = ANY(${linkedIds}::int[])` : Prisma.empty}
            ${cashierIds.length
              ? Prisma.sql`OR (r.cash_session_id IS NULL
                   AND r.processed_at >= ${minOpen}
                   AND r.processed_at <= ${maxClose}
                   AND r.processed_by_user_id = ANY(${cashierIds}::int[]))`
              : Prisma.empty}
          )
      `
    : [];

  const refundSession = (r: RefundRow): number | null => {
    if (r.cash_session_id != null && sessionSet.has(r.cash_session_id)) return r.cash_session_id;
    const l = linked.get(r.id);
    if (l != null) return l;
    if (r.cash_session_id != null || !r.processed_at) return null;
    const s = sessions.find(
      (x) =>
        r.processed_at! >= x.opened_at &&
        r.processed_at! <= (x.closed_at ?? now) &&
        (r.processed_by_user_id === x.opened_by || r.processed_by_user_id === x.closed_by),
    );
    return s?.id ?? null;
  };
  const refundIds = refunds.filter((r) => refundSession(r) != null).map((r) => r.id);

  if (refundIds.length) {
    const refundLines = await db.$queryRaw<RefundLineRow[]>`
      SELECT ri.refund_id,
             ri.quantity AS refund_quantity,
             ri.refund_amount,
             ri.tax_amount AS refund_tax,
             ri.discount_amount AS refund_discount,
             COALESCE(o.seller_user_id, o.created_by_user_id) AS seller_id,
             ${lineSelect}
      FROM refund_items ri
      JOIN order_items oi ON oi.id = ri.order_item_id
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN products p ON p.id = oi.product_id
      LEFT JOIN product_variants pv ON pv.id = oi.product_variant_id
      WHERE o.store_id = ${store_id}
        AND ri.refund_id = ANY(${refundIds}::int[])
    `;
    for (const raw of refundLines) {
      if (sellers && (raw.seller_id == null || !sellers.has(raw.seller_id))) continue;
      const qty = Number(raw.quantity ?? 0);
      const rq = Number(raw.refund_quantity ?? 0);
      if (qty <= 0 || rq <= 0) continue;
      const { measure } = lineMeasure(raw);
      const b = bucketFor(buckets, raw);
      const net = cents(raw.refund_amount);
      const tax = cents(raw.refund_tax);
      const discount = cents(raw.refund_discount);
      b.returned_m += milli((measure * Math.min(rq, qty)) / qty);
      b.ret_net += net;
      b.ret_tax += tax;
      b.ret_discount += discount;
      b.ret_gross += net - tax + discount;
    }
  }

  const rows = [...buckets.values()].map(toRow);
  const totals = sumSessionProductRows(rows);

  // --- 4. Cuadre contra las ventas del cierre ---
  // El cierre cuenta las órdenes cuyo PRIMER cobro es de la sesión, sin
  // canceladas ni reembolsadas, por su total de productos.
  const goods = (o: AttributionRow) =>
    cents(o.subtotal_amount) - cents(o.discount_amount) + cents(o.tax_amount);
  const inClose = (o: AttributionRow) =>
    o.close_session_id != null &&
    sessionSet.has(o.close_session_id) &&
    o.state !== 'cancelled' &&
    o.state !== 'refunded' &&
    sellerOk(o);
  let close_c = 0;
  const causes = new Map<SessionProductReconciliationKind, { count: number; amount: number }>();
  const addCause = (k: SessionProductReconciliationKind, amount: number) => {
    const c = causes.get(k) ?? { count: 0, amount: 0 };
    c.count++;
    c.amount += amount;
    causes.set(k, c);
  };
  for (const o of attribution) {
    const here = countedIds.has(o.order_id);
    const closeHas = inClose(o);
    if (closeHas) close_c += goods(o);
    if (here && !closeHas) {
      addCause(
        o.state === 'refunded'
          ? 'fully_refunded_orders'
          : o.close_session_id == null && o.first_sale_session_id != null
            ? 'service_deposit_orders'
            : 'registered_here_not_collected',
        goods(o),
      );
    } else if (!here && closeHas) {
      addCause('collected_here_registered_elsewhere', -goods(o));
    }
  }
  // La venta anterior de una orden que se volvió a usar se devolvió completa.
  for (const amount of previousSold.values()) addCause('fully_refunded_orders', amount);
  const sold_c = cents(totals.sold_amount);
  const explained = [...causes.values()].reduce((s, c) => s + c.amount, 0);
  const residual = sold_c - close_c - explained;
  if (residual !== 0) addCause('other', residual);

  return {
    rows,
    totals,
    orders_count: soldIds.size,
    reconciliation: {
      close_sales_amount: fromCents(close_c),
      products_sold_amount: totals.sold_amount,
      difference: fromCents(sold_c - close_c),
      matches: sold_c === close_c,
      causes: [...causes.entries()].map(([kind, c]) => ({
        kind,
        count: kind === 'other' ? 0 : c.count,
        amount: fromCents(c.amount),
      })),
    },
  };
}

/** Fila del Excel: misma información que la fila de la pantalla. */
export function toSessionProductSheetRow(
  r: SessionProductSalesRow,
): Record<string, unknown> {
  return {
    product: r.variant_name ? `${r.product_name} - ${r.variant_name}` : r.product_name,
    sku: r.sku ?? '',
    unit: r.unit ?? 'und',
    sold_quantity: r.sold_quantity,
    returned_quantity: r.returned_quantity,
    net_quantity: r.net_quantity,
    gross_amount: r.gross_amount,
    discount_amount: r.discount_amount,
    tax_amount: r.tax_amount,
    net_amount: r.net_amount,
    returned_amount: r.returned_amount,
  };
}
