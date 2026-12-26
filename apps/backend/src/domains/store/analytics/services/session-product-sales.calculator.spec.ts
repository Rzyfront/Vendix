import { Prisma } from '@prisma/client';
import {
  attributeOrderToSession,
  computeSessionProductSales,
  filterSortSessionProductRows,
  SessionProductSalesDb,
  SessionProductSalesRow,
  toSessionProductSheetRow,
} from './session-product-sales.calculator';

/**
 * QUI-1288 — el cálculo único de «Productos vendidos» por sesión de caja.
 * La base se simula: cada consulta se reconoce por su SQL y devuelve filas.
 */

const D = (v: number) => new Prisma.Decimal(v);
const OPEN = new Date('2026-12-17T13:00:00Z');
const CLOSE = new Date('2026-12-17T23:00:00Z');

type Fixture = {
  orders: Array<Record<string, unknown>>;
  lines: Array<Record<string, unknown>>;
  sessions?: Array<Record<string, unknown>>;
  linked?: Array<{ session_id: number; reference: string }>;
  refunds?: Array<Record<string, unknown>>;
  refundLines?: Array<Record<string, unknown>>;
};

function fakeDb(f: Fixture) {
  const calls: string[] = [];
  const db: SessionProductSalesDb = {
    $queryRaw: ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      calls.push(sql);
      let rows: unknown[] = [];
      if (sql.includes('WITH cand')) rows = f.orders;
      else if (sql.includes('FROM refund_items ri')) rows = f.refundLines ?? [];
      else if (sql.includes('FROM order_items oi')) {
        // La lista de órdenes viaja como UN parámetro int[] (= ANY).
        const ids = new Set((values[2] as number[]) ?? []);
        rows = f.lines.filter((l) => ids.has(l.order_id as number));
      } else if (sql.includes('FROM cash_register_sessions')) rows = f.sessions ?? [];
      else if (sql.includes("LIKE 'refund:%'")) rows = f.linked ?? [];
      else if (sql.includes('FROM refunds r')) rows = f.refunds ?? [];
      return Promise.resolve(rows);
    }) as unknown as SessionProductSalesDb['$queryRaw'],
  };
  return { db, calls };
}

const order = (id: number, o: Partial<Record<string, unknown>> = {}) => {
  const r: Record<string, unknown> = {
    order_id: id,
    state: 'finished',
    payment_form: '1',
    origin_cash_session_id: 10,
    first_sale_session_id: 10,
    seller_id: 7,
    subtotal_amount: D(0),
    discount_amount: D(0),
    tax_amount: D(0),
    ...o,
  };
  // Sin anticipos, el cierre cuenta la orden en la sesión de su primer cobro.
  return { close_session_id: r.first_sale_session_id, ...r };
};

const line = (
  id: number,
  order_id: number,
  product_id: number,
  name: string,
  quantity: number,
  total: number,
  extra: Partial<Record<string, unknown>> = {},
) => ({
  order_item_id: id,
  order_id,
  product_id,
  product_variant_id: null,
  line_name: name,
  line_sku: null,
  product_name: name,
  product_sku: `SKU-${product_id}`,
  variant_name: null,
  variant_sku: null,
  quantity,
  weight: null,
  weight_unit: null,
  total_price: D(total),
  discount_amount: D(0),
  tax_amount_item: D(0),
  price_unit_quantity: null,
  taxes: null,
  cancelled: false,
  refunded_valid_qty: null,
  ...extra,
});

const SESSION_10 = { id: 10, opened_at: OPEN, closed_at: CLOSE, opened_by: 7, closed_by: 7 };

/** Sesión 10: (2 cafés + 1 pan), (1 café), (3 panes). Café 3.000, pan 2.000. */
function threeSales(): Fixture {
  return {
    orders: [
      order(1, { subtotal_amount: D(8000) }),
      order(2, { subtotal_amount: D(3000) }),
      order(3, { subtotal_amount: D(6000) }),
    ],
    lines: [
      line(11, 1, 100, 'Café', 2, 6000),
      line(12, 1, 200, 'Pan', 1, 2000),
      line(21, 2, 100, 'Café', 1, 3000),
      line(31, 3, 200, 'Pan', 3, 6000),
    ],
    sessions: [SESSION_10],
  };
}

const byName = (rows: SessionProductSalesRow[], name: string): SessionProductSalesRow =>
  rows.find((r) => r.product_name === name)!;

describe('computeSessionProductSales (QUI-1288)', () => {
  it('3 ventas de la sesión: Café 3 y Pan 4 con sus montos netos, cuadrando con el cierre', async () => {
    const { db } = fakeDb(threeSales());
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });

    const cafe = byName(res.rows, 'Café');
    const pan = byName(res.rows, 'Pan');
    expect(cafe).toMatchObject({ sold_quantity: 3, returned_quantity: 0, net_quantity: 3, net_amount: 9000, sku: 'SKU-100', unit: null });
    expect(pan).toMatchObject({ sold_quantity: 4, net_quantity: 4, net_amount: 8000 });
    expect(res.totals.net_amount).toBe(17000);
    expect(res.orders_count).toBe(3);
    expect(res.reconciliation).toMatchObject({ close_sales_amount: 17000, matches: true, causes: [] });
  });

  it('una devolución de 1 café en la misma sesión deja Café en 2 netos, con la devolución visible', async () => {
    const f = threeSales();
    f.refunds = [{ id: 900, cash_session_id: 10, processed_at: OPEN, processed_by_user_id: 7 }];
    f.refundLines = [
      {
        ...line(11, 1, 100, 'Café', 2, 6000),
        refund_id: 900,
        refund_quantity: 1,
        refund_amount: D(3000),
        refund_tax: D(0),
        refund_discount: D(0),
        seller_id: 7,
      },
    ];
    const { db } = fakeDb(f);
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });

    const cafe = byName(res.rows, 'Café');
    expect(cafe).toMatchObject({ sold_quantity: 3, returned_quantity: 1, net_quantity: 2, net_amount: 6000, returned_amount: 3000 });
    expect(res.totals.returned_amount).toBe(3000);
  });

  it('una orden de otra caja no entra: cada sesión ve solo sus ventas', async () => {
    const f = threeSales();
    // La orden 4 es de la sesión 20 (otra caja, el mismo día).
    f.orders.push(order(4, { origin_cash_session_id: 20, first_sale_session_id: 20 }));
    f.lines.push(line(41, 4, 100, 'Café', 5, 15000));
    const { db } = fakeDb(f);
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });
    expect(byName(res.rows, 'Café').sold_quantity).toBe(3);
  });

  it('anuladas y borradores no cuentan; la venta a crédito cuenta en su sesión y la diferencia con el cierre se explica', async () => {
    const f = threeSales();
    f.orders.push(order(5, { state: 'cancelled' }));
    f.orders.push(order(6, { state: 'draft', first_sale_session_id: null }));
    // Crédito registrado en la 10 sin cobro aquí (el abono fue en la 20).
    f.orders.push(order(7, { payment_form: '2', first_sale_session_id: 20, subtotal_amount: D(2000) }));
    // Abono en la 10 a un crédito registrado en la 30: el producto NO se cuenta otra vez.
    f.orders.push(order(8, { payment_form: '2', origin_cash_session_id: 30, first_sale_session_id: 10, subtotal_amount: D(4000) }));
    f.lines.push(line(51, 5, 100, 'Café', 9, 27000));
    f.lines.push(line(61, 6, 100, 'Café', 9, 27000));
    f.lines.push(line(71, 7, 200, 'Pan', 1, 2000));
    f.lines.push(line(81, 8, 300, 'Torta', 1, 4000));
    const { db } = fakeDb(f);
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });

    expect(byName(res.rows, 'Café').sold_quantity).toBe(3);
    expect(byName(res.rows, 'Pan').sold_quantity).toBe(5);
    expect(res.rows.find((r) => r.product_name === 'Torta')).toBeUndefined();
    expect(res.reconciliation.matches).toBe(false);
    expect(res.reconciliation.close_sales_amount).toBe(21000);
    expect(res.reconciliation.products_sold_amount).toBe(19000);
    expect(res.reconciliation.causes).toEqual([
      { kind: 'registered_here_not_collected', count: 1, amount: 2000 },
      { kind: 'collected_here_registered_elsewhere', count: 1, amount: -4000 },
    ]);
  });

  it('los productos por peso muestran su unidad y descuentos/impuestos por línea', async () => {
    const { db } = fakeDb({
      orders: [order(1, { subtotal_amount: D(10000), discount_amount: D(1000), tax_amount: D(1710) })],
      lines: [
        line(11, 1, 400, 'Queso', 1, 10000, {
          weight: D(0.75),
          weight_unit: 'kg',
          discount_amount: D(1000),
          taxes: D(1710),
        }),
      ],
      sessions: [SESSION_10],
    });
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });
    expect(res.rows[0]).toMatchObject({
      unit: 'kg',
      sold_quantity: 0.75,
      gross_amount: 10000,
      discount_amount: 1000,
      tax_amount: 1710,
      net_amount: 10710,
    });
    expect(res.reconciliation.matches).toBe(true);
  });

  it('una línea cancelada solo cuenta si se cobró y se devolvió (neto 0)', async () => {
    const f = threeSales();
    f.lines.push(line(13, 1, 300, 'Torta', 2, 8000, { cancelled: true, refunded_valid_qty: null }));
    f.lines.push(line(14, 1, 500, 'Jugo', 1, 4000, { cancelled: true, refunded_valid_qty: 1 }));
    f.refunds = [{ id: 901, cash_session_id: 10, processed_at: OPEN, processed_by_user_id: 7 }];
    f.refundLines = [
      { ...line(14, 1, 500, 'Jugo', 1, 4000), refund_id: 901, refund_quantity: 1, refund_amount: D(4000), refund_tax: D(0), refund_discount: D(0), seller_id: 7 },
    ];
    const { db } = fakeDb(f);
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });
    expect(res.rows.find((r) => r.product_name === 'Torta')).toBeUndefined();
    expect(byName(res.rows, 'Jugo')).toMatchObject({ sold_quantity: 1, returned_quantity: 1, net_quantity: 0, net_amount: 0 });
  });

  it('QUI-1311: cancelar una venta ya reembolsada no cambia las cajas cerradas', async () => {
    const at = async (session: number, cancelled: boolean) => {
      const sold = { cancelled, refunded_valid_qty: cancelled ? 1 : null };
      const f = threeSales();
      // Vendida en la 10, reembolsada en la 20 y cancelada después: el
      // encabezado queda en cero y la consulta trae el estado anterior.
      f.orders.push(
        order(4, { state: 'refunded', is_cancelled: cancelled, subtotal_amount: D(cancelled ? 0 : 5000) }),
      );
      f.lines.push(line(41, 4, 300, 'Torta', 1, 5000, sold));
      f.sessions = [{ ...SESSION_10, id: session }];
      if (session === 20) {
        f.orders = [];
        f.refunds = [{ id: 902, cash_session_id: 20, processed_at: OPEN, processed_by_user_id: 7 }];
        f.refundLines = [
          { ...line(41, 4, 300, 'Torta', 1, 5000, sold), refund_id: 902, refund_quantity: 1, refund_amount: D(5000), refund_tax: D(0), refund_discount: D(0), seller_id: 7 },
        ];
      }
      return computeSessionProductSales(fakeDb(f).db, { store_id: 1, session_ids: [session] });
    };
    const monday = await at(10, true);
    expect(byName(monday.rows, 'Torta')).toMatchObject({ sold_quantity: 1, returned_quantity: 0, net_amount: 5000 });
    expect(monday.reconciliation.causes).toEqual([{ kind: 'fully_refunded_orders', count: 1, amount: 5000 }]);
    expect(monday).toEqual(await at(10, false));
    const tuesday = await at(20, true);
    expect(byName(tuesday.rows, 'Torta')).toMatchObject({ sold_quantity: 0, returned_quantity: 1, net_amount: -5000 });
    expect(tuesday).toEqual(await at(20, false));
  });

  it('devolución legado sin sesión: se atribuye por ventana y cajero; fuera de ellos no', async () => {
    const f = threeSales();
    f.refunds = [
      { id: 902, cash_session_id: null, processed_at: new Date('2026-12-17T15:00:00Z'), processed_by_user_id: 7 },
      { id: 903, cash_session_id: null, processed_at: new Date('2026-12-17T15:00:00Z'), processed_by_user_id: 99 },
    ];
    const { db, calls } = fakeDb(f);
    await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });
    // Solo el reembolso del cajero (902) llega a pedir sus líneas.
    expect(calls.some((c) => c.includes('FROM refund_items ri'))).toBe(true);
  });

  it('filtra por vendedor', async () => {
    const f = threeSales();
    f.orders[2] = order(3, { seller_id: 8, subtotal_amount: D(6000) });
    const { db } = fakeDb(f);
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10], seller_user_ids: [8] });
    expect(res.rows.map((r) => [r.product_name, r.sold_quantity])).toEqual([['Pan', 3]]);
  });

  it('sin sesiones no consulta nada', async () => {
    const { db, calls } = fakeDb(threeSales());
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [] });
    expect(res.rows).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('miles de órdenes: cada lista de ids va como UN solo parámetro (sin topar el límite de Postgres)', async () => {
    const N = 70_000;
    const orders = Array.from({ length: N }, (_, i) => order(i + 1, { subtotal_amount: D(1000) }));
    const seen: Array<{ sql: string; values: unknown[] }> = [];
    const base = fakeDb({ orders, lines: [line(1, 1, 100, 'Café', 1, 1000)], sessions: [SESSION_10] }).db;
    const db: SessionProductSalesDb = {
      $queryRaw: ((s: TemplateStringsArray, ...v: unknown[]) => {
        seen.push({ sql: s.join('?'), values: v });
        return (base.$queryRaw as any)(s, ...v);
      }) as unknown as SessionProductSalesDb['$queryRaw'],
    };
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });
    expect(res.orders_count).toBe(N);
    const linesCall = seen.find((c) => c.sql.includes('FROM order_items oi'))!;
    expect(linesCall.sql).toContain('oi.order_id = ANY(');
    expect(linesCall.values[2]).toHaveLength(N);
    // Ninguna consulta arma la lista de ids como un parámetro por id.
    for (const c of seen) {
      const flat = Prisma.sql(c.sql.split('?') as unknown as TemplateStringsArray, ...c.values);
      expect(flat.values.length).toBeLessThan(50);
    }
  });

  it('la cantidad devuelta solo se busca para líneas canceladas (CASE perezoso)', async () => {
    let linesSql = '';
    const base = fakeDb(threeSales()).db;
    const db: SessionProductSalesDb = {
      $queryRaw: ((st: TemplateStringsArray, ...v: unknown[]) => {
        const joined = st.join('?');
        if (joined.includes('FROM order_items oi')) linesSql = Prisma.sql(st, ...v).sql;
        return (base.$queryRaw as any)(st, ...v);
      }) as unknown as SessionProductSalesDb['$queryRaw'],
    };
    await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });
    expect(linesSql.replace(/\s+/g, ' ')).toContain(
      "CASE WHEN oi.cancelled_at IS NOT NULL OR o.state::text = 'cancelled' THEN",
    );
  });

  it('venta con anticipo cobrado en otra sesión: cuenta en la del cobro final y el cuadre lo explica', async () => {
    const f = threeSales();
    // Anticipo en la 5 (primer movimiento) y cobro final en la 10: el cierre
    // real no la cuenta en ninguna sesión.
    f.orders.push(order(9, { first_sale_session_id: 10, close_session_id: null, subtotal_amount: D(5000) }));
    f.lines.push(line(91, 9, 600, 'Masaje', 1, 5000));
    const { db } = fakeDb(f);
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });
    expect(byName(res.rows, 'Masaje').sold_quantity).toBe(1);
    expect(res.reconciliation.close_sales_amount).toBe(17000);
    expect(res.reconciliation.matches).toBe(false);
    expect(res.reconciliation.causes).toEqual([
      { kind: 'service_deposit_orders', count: 1, amount: 5000 },
    ]);
  });

  it('el impuesto de respaldo usa las unidades de precio (price_unit_quantity), como el helper canónico', async () => {
    const { db } = fakeDb({
      orders: [order(1, { subtotal_amount: D(2000), tax_amount: D(200) })],
      // 4 unidades con precio por paquete de 2: 2 unidades de precio × 100.
      lines: [line(11, 1, 700, 'Huevos', 4, 2000, { tax_amount_item: D(100), price_unit_quantity: 2 })],
      sessions: [SESSION_10],
    });
    const res = await computeSessionProductSales(db, { store_id: 1, session_ids: [10] });
    expect(res.rows[0]).toMatchObject({ tax_amount: 200, net_amount: 2200 });
    expect(res.reconciliation.matches).toBe(true);
  });

  it('totales con unidades mezcladas se marcan para no sumar und con kg', async () => {
    const f = threeSales();
    expect((await computeSessionProductSales(fakeDb(f).db, { store_id: 1, session_ids: [10] })).totals.mixed_units).toBe(false);
    f.lines.push(line(15, 1, 400, 'Queso', 1, 1000, { weight: D(0.75), weight_unit: 'kg' }));
    const res = await computeSessionProductSales(fakeDb(f).db, { store_id: 1, session_ids: [10] });
    expect(res.totals.mixed_units).toBe(true);
  });

  it('toda consulta lleva el store_id como parámetro', async () => {
    const seen: unknown[][] = [];
    const base = fakeDb(threeSales()).db;
    const db: SessionProductSalesDb = {
      $queryRaw: ((s: TemplateStringsArray, ...v: unknown[]) => {
        seen.push(v);
        return (base.$queryRaw as any)(s, ...v);
      }) as unknown as SessionProductSalesDb['$queryRaw'],
    };
    await computeSessionProductSales(db, { store_id: 77, session_ids: [10] });
    expect(seen.length).toBeGreaterThan(0);
    for (const v of seen) expect(v).toContain(77);
  });
});

describe('attributeOrderToSession', () => {
  const base = { state: 'finished', payment_form: '1', origin_cash_session_id: 1, first_sale_session_id: 2 };
  it('venta inmediata / mesa cobrada después: sesión del primer cobro', () => {
    expect(attributeOrderToSession(base)).toBe(2);
  });
  it('crédito: sesión donde se registró', () => {
    expect(attributeOrderToSession({ ...base, payment_form: '2' })).toBe(1);
  });
  it('sin cobro en caja: origen solo si la venta quedó cerrada', () => {
    expect(attributeOrderToSession({ ...base, first_sale_session_id: null })).toBe(1);
    expect(attributeOrderToSession({ ...base, state: 'processing', first_sale_session_id: null })).toBeNull();
  });
  it('anuladas, borradores y ventas viejas sin sesión no se atribuyen', () => {
    expect(attributeOrderToSession({ ...base, state: 'cancelled' })).toBeNull();
    expect(attributeOrderToSession({ ...base, state: 'draft' })).toBeNull();
    expect(attributeOrderToSession({ ...base, origin_cash_session_id: null, first_sale_session_id: null })).toBeNull();
  });
});

describe('filterSortSessionProductRows', () => {
  const rows = [
    { product_name: 'Café', variant_name: null, sku: 'CAF-1', net_quantity: 2, net_amount: 6000 },
    { product_name: 'Pan', variant_name: 'Integral', sku: 'PAN-2', net_quantity: 4, net_amount: 8000 },
  ] as any;
  it('busca por nombre sin tildes, variante o SKU', () => {
    expect(filterSortSessionProductRows(rows, { search: 'cafe' }).map((r) => r.product_name)).toEqual(['Café']);
    expect(filterSortSessionProductRows(rows, { search: 'integral' }).map((r) => r.product_name)).toEqual(['Pan']);
    expect(filterSortSessionProductRows(rows, { search: 'caf-1' }).map((r) => r.product_name)).toEqual(['Café']);
  });
  it('ordena por cantidad o monto', () => {
    expect(filterSortSessionProductRows(rows, { sort: 'quantity_asc' }).map((r) => r.product_name)).toEqual(['Café', 'Pan']);
    expect(filterSortSessionProductRows(rows, { sort: 'amount_desc' }).map((r) => r.product_name)).toEqual(['Pan', 'Café']);
  });
  it('la fila del Excel lleva el nombre con variante y la unidad', () => {
    expect(toSessionProductSheetRow({ ...rows[1], unit: null } as any)).toMatchObject({ product: 'Pan - Integral', unit: 'und' });
  });
});
