import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * r2 H4 — C6 «igual en todos los flujos»: the revenue cascade
 * (variant > product > product category > mapping) also applies to the POS
 * sale without invoice, the credit sale, the layaway and the refund (debit
 * side), not only to the invoice.
 */
describe('AutoEntryService · cascada de ingreso fuera de la factura (r2 H4)', () => {
  const POSTABLE = new Set(['413505', '414010', '413510']);

  /** Restaurant category → 414010; one product without account. */
  const restaurantItem = (base: number) => ({
    products: {
      account_code: null,
      product_categories: [{ categories: { account_code: '414010' } }],
    },
    product_variants: null,
    base,
  });
  const plainItem = (base: number) => ({
    products: { account_code: null, product_categories: [] },
    product_variants: null,
    base,
  });

  const build = (items: Array<ReturnType<typeof restaurantItem>>) => {
    const chart_of_accounts = {
      findFirst: jest.fn(async ({ where }: any) =>
        POSTABLE.has(where.code)
          ? { id: 1, code: where.code, name: where.code, is_active: true, accepts_entries: true }
          : null,
      ),
    };
    const db = {
      chart_of_accounts,
      order_items: {
        findMany: jest.fn(async () =>
          items.map((i) => ({ total_price: i.base, products: i.products, product_variants: i.product_variants })),
        ),
      },
      layaway_items: {
        findMany: jest.fn(async () =>
          items.map((i) => ({ subtotal: i.base, products: i.products, product_variants: i.product_variants })),
        ),
      },
      refund_items: {
        findMany: jest.fn(async () =>
          items.map((i) => ({
            refund_amount: i.base * 1.19,
            tax_amount: i.base * 0.19,
            order_items: { products: i.products, product_variants: i.product_variants },
          })),
        ),
      },
    };
    const prisma = { withoutScope: () => db, chart_of_accounts };
    const mapping = {
      getMapping: jest.fn(async (_o: number, key: string) => {
        const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
        return code ? { account_code: code, source: 'default' } : null;
      }),
    };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }) } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, db };
  };

  const resolve = (service: AutoEntryService, args: any) =>
    (service as any).resolveSaleRevenueLines(args) as Promise<any[]>;

  it('venta POS sin factura: la línea de la categoría va a 414010 y el resto al mapeo', async () => {
    const { service, db } = build([restaurantItem(60000), plainItem(40000)]);
    const lines = await resolve(service, {
      organization_id: 1,
      store_id: 3,
      source: { kind: 'order', order_id: 77 },
      revenue_total: 100000,
      default_mapping_key: 'payment.received.revenue',
      label: 'Venta directa',
    });
    expect(lines).toEqual([
      expect.objectContaining({ account_code: '413505', credit_amount: 40000, debit_amount: 0 }),
      expect.objectContaining({ account_code: '414010', credit_amount: 60000, debit_amount: 0 }),
    ]);
    expect(db.order_items.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          order_id: 77,
          cancelled_at: null,
          orders: { stores: { organization_id: 1 } },
        },
      }),
    );
  });

  it('separé: usa los ítems del plan', async () => {
    const { service } = build([restaurantItem(50000)]);
    const lines = await resolve(service, {
      organization_id: 1,
      source: { kind: 'layaway', plan_id: 5 },
      revenue_total: 50000,
      default_mapping_key: 'layaway.completed.revenue',
      label: 'Ingreso separé',
    });
    expect(lines).toEqual([
      expect.objectContaining({ account_code: '414010', credit_amount: 50000 }),
    ]);
  });

  it('devolución: debita la cuenta de la categoría con la base neta de impuesto', async () => {
    const { service } = build([restaurantItem(60000), plainItem(40000)]);
    const lines = await resolve(service, {
      organization_id: 1,
      source: { kind: 'refund', refund_id: 8 },
      revenue_total: 100000,
      default_mapping_key: 'refund.completed.revenue',
      label: 'Ingresos (reversa)',
      side: 'debit',
    });
    const byCode = Object.fromEntries(lines.map((l: any) => [l.account_code, l]));
    expect(byCode['414010']).toMatchObject({ debit_amount: 60000, credit_amount: 0 });
    expect(lines.reduce((s: number, l: any) => s + l.debit_amount, 0)).toBe(100000);
  });

  it('sin pedido o sin cuentas propias: una sola línea al mapeo, como antes', async () => {
    const none = build([plainItem(100000)]);
    expect(
      await resolve(none.service, {
        organization_id: 1,
        source: { kind: 'order', order_id: null },
        revenue_total: 100000,
        default_mapping_key: 'credit_sale.created.revenue',
        label: 'Ingreso venta a crédito',
      }),
    ).toEqual([
      { account_code: DEFAULT_ACCOUNT_MAPPINGS['credit_sale.created.revenue'].code, description: 'Ingreso venta a crédito', debit_amount: 0, credit_amount: 100000 },
    ]);
    expect(none.db.order_items.findMany).not.toHaveBeenCalled();
  });

  it('si la lectura de ítems falla, el asiento no se pierde: cae al mapeo', async () => {
    const { service, db } = build([]);
    db.order_items.findMany.mockRejectedValueOnce(new Error('boom'));
    const lines = await resolve(service, {
      organization_id: 1,
      source: { kind: 'order', order_id: 9 },
      revenue_total: 1000,
      default_mapping_key: 'payment.received.revenue',
      label: 'Venta directa',
    });
    expect(lines).toEqual([expect.objectContaining({ account_code: '413505', credit_amount: 1000 })]);
  });

  it('el separé completado cuadra con la línea de la categoría', async () => {
    const { service } = build([restaurantItem(30000), plainItem(20000)]);
    await service.onLayawayCompleted({
      plan_id: 5,
      plan_number: 'SEP-5',
      organization_id: 1,
      store_id: 3,
      total_amount: 50000,
    });
    const { lines } = (service.createAutoEntry as jest.Mock).mock.calls[0][0];
    const debit = lines.reduce((s: number, l: any) => s + l.debit_amount, 0);
    const credit = lines.reduce((s: number, l: any) => s + l.credit_amount, 0);
    expect(debit).toBe(credit);
    expect(lines).toEqual(
      expect.arrayContaining([expect.objectContaining({ account_code: '414010', credit_amount: 30000 })]),
    );
  });

  it('r3 H3: una cuenta que solo existe en la entidad de otra tienda cae al mapeo', async () => {
    const { service, db } = build([restaurantItem(60000), plainItem(40000)]);
    // 414010 is postable only in sibling entity 20; the entry posts to 10.
    db.chart_of_accounts.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.code !== '414010' && POSTABLE.has(where.code)) {
        return { id: 1, code: where.code, name: where.code, is_active: true, accepts_entries: true };
      }
      if (where.code === '414010' && (!('accounting_entity_id' in where) || where.accounting_entity_id === 20)) {
        return { id: 2, code: '414010', name: 'Restaurante', is_active: true, accepts_entries: true };
      }
      return null;
    });
    const lines = await resolve(service, {
      organization_id: 1,
      store_id: 3,
      source: { kind: 'order', order_id: 77 },
      revenue_total: 100000,
      default_mapping_key: 'payment.received.revenue',
      label: 'Venta directa',
    });
    expect(lines).toEqual([
      expect.objectContaining({ account_code: '413505', credit_amount: 100000 }),
    ]);
  });

  it('r3 H5: la cascada POS no lee líneas de pedido canceladas', async () => {
    const { service, db } = build([plainItem(100000)]);
    await resolve(service, {
      organization_id: 1,
      source: { kind: 'order', order_id: 12 },
      revenue_total: 100000,
      default_mapping_key: 'payment.received.revenue',
      label: 'Venta directa',
    });
    expect(db.order_items.findMany.mock.calls[0][0].where).toMatchObject({
      order_id: 12,
      cancelled_at: null,
    });
  });
});
