import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  MAX_CASH_SESSIONS_PER_PRODUCT_REPORT,
  SalesAnalyticsService,
} from './sales-analytics.service';
import {
  computeSessionProductSales,
  SessionProductSalesDb,
} from './session-product-sales.calculator';

/**
 * QUI-1288 — «Por Producto» con los filtros Caja / Sesión usa el mismo cálculo
 * del detalle de la sesión: mismas cifras. Sin esos filtros, el cálculo viejo
 * por fecha no cambia.
 */

const D = (v: number) => new Prisma.Decimal(v);
const STORE_ID = 1;

/** Base simulada: sesión 10 con (2 cafés + 1 pan) y (3 panes). */
function fakeRaw(): SessionProductSalesDb {
  const orders = [1, 2].map((id) => ({
    order_id: id,
    state: 'finished',
    payment_form: '1',
    origin_cash_session_id: 10,
    first_sale_session_id: 10,
    close_session_id: 10,
    seller_id: 7,
    subtotal_amount: D(id === 1 ? 8000 : 6000),
    discount_amount: D(0),
    tax_amount: D(0),
  }));
  const line = (id: number, order_id: number, pid: number, name: string, q: number, t: number) => ({
    order_item_id: id,
    order_id,
    product_id: pid,
    product_variant_id: null,
    line_name: name,
    line_sku: null,
    product_name: name,
    product_sku: `SKU-${pid}`,
    variant_name: null,
    variant_sku: null,
    quantity: q,
    weight: null,
    weight_unit: null,
    total_price: D(t),
    discount_amount: D(0),
    tax_amount_item: D(0),
    price_unit_quantity: null,
    taxes: null,
    cancelled: false,
    refunded_valid_qty: null,
  });
  const lines = [
    line(11, 1, 100, 'Café', 2, 6000),
    line(12, 1, 200, 'Pan', 1, 2000),
    line(21, 2, 200, 'Pan', 3, 6000),
  ];
  return {
    $queryRaw: ((strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('WITH cand')) return Promise.resolve(orders);
      if (sql.includes('FROM order_items oi')) return Promise.resolve(lines);
      if (sql.includes('FROM cash_register_sessions')) {
        return Promise.resolve([
          {
            id: 10,
            opened_at: new Date('2026-12-17T13:00:00Z'),
            closed_at: new Date('2026-12-17T23:00:00Z'),
            opened_by: 7,
            closed_by: 7,
          },
        ]);
      }
      return Promise.resolve([]);
    }) as unknown as SessionProductSalesDb['$queryRaw'],
  };
}

describe('SalesAnalyticsService.getSalesByProduct — Caja / Sesión (QUI-1288)', () => {
  let service: SalesAnalyticsService;
  let prisma: {
    store_settings: { findFirst: jest.Mock };
    cash_register_sessions: { findMany: jest.Mock };
    order_items: { groupBy: jest.Mock };
    products: { findMany: jest.Mock };
    withoutScope: jest.Mock;
  };
  let raw: SessionProductSalesDb;

  beforeEach(() => {
    raw = fakeRaw();
    prisma = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      cash_register_sessions: { findMany: jest.fn().mockResolvedValue([{ id: 10 }]) },
      order_items: { groupBy: jest.fn().mockResolvedValue([]) },
      products: { findMany: jest.fn().mockResolvedValue([]) },
      withoutScope: jest.fn(() => raw),
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, is_super_admin: false, is_owner: false } as never);
    service = new SalesAnalyticsService(prisma as never, {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
    } as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it('filtrado por una sesión da las mismas cifras que el detalle de la sesión', async () => {
    const detail = await computeSessionProductSales(raw, { store_id: STORE_ID, session_ids: [10] });
    const rows = (await service.getSalesByProduct({
      cash_session_id: 10,
      date_from: '2026-12-17',
      date_to: '2026-12-17',
    } as never)) as Array<Record<string, unknown>>;

    expect(prisma.cash_register_sessions.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: STORE_ID, id: 10 } }),
    );
    expect(rows).toHaveLength(detail.rows.length);
    for (const d of detail.rows) {
      const r = rows.find((x) => x.row_key === d.row_key)!;
      expect(r).toMatchObject({
        units_sold: d.sold_quantity,
        units_returned: d.returned_quantity,
        units_net: d.net_quantity,
        revenue: d.gross_amount,
        discount_amount: d.discount_amount,
        tax_amount: d.tax_amount,
        net_amount: d.net_amount,
      });
    }
    expect(rows.find((x) => x.product_name === 'Pan')).toMatchObject({ units_net: 4, net_amount: 8000 });
    expect(prisma.order_items.groupBy).not.toHaveBeenCalled();
  });

  it('solo Caja: sesiones de esa caja y tienda en el período, con tope', async () => {
    await service.getSalesByProduct({
      cash_register_id: 3,
      date_from: '2026-12-01',
      date_to: '2026-12-17',
    } as never);
    const args = prisma.cash_register_sessions.findMany.mock.calls[0][0];
    expect(args.where).toMatchObject({ store_id: STORE_ID, cash_register_id: 3 });
    expect(args.where.opened_at).toBeDefined();
    expect(args.take).toBe(MAX_CASH_SESSIONS_PER_PRODUCT_REPORT + 1);
  });

  it('solo Caja con demasiadas sesiones en el período: pide acotar en vez de cargar todo', async () => {
    prisma.cash_register_sessions.findMany.mockResolvedValue(
      Array.from({ length: MAX_CASH_SESSIONS_PER_PRODUCT_REPORT + 1 }, (_, i) => ({ id: i + 1 })),
    );
    await expect(
      service.getSalesByProduct({ cash_register_id: 3, date_from: '2026-01-01', date_to: '2026-12-17' } as never),
    ).rejects.toMatchObject({ errorCode: 'SYS_VALIDATION_001' });
    expect(prisma.withoutScope).not.toHaveBeenCalled();
  });

  it('sin Caja ni Sesión el cálculo por fecha no cambia (no toca sesiones)', async () => {
    await service.getSalesByProduct({ date_from: '2026-12-17', date_to: '2026-12-17' } as never);
    expect(prisma.order_items.groupBy).toHaveBeenCalled();
    expect(prisma.cash_register_sessions.findMany).not.toHaveBeenCalled();
    expect(prisma.withoutScope).not.toHaveBeenCalled();
  });
});
