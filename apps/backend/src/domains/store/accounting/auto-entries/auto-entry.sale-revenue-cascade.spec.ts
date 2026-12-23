import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * r2 H4 — C6 «igual en todos los flujos»: the revenue cascade
 * (variant > product > product category > mapping) also applies to the POS
 * sale without invoice, the credit sale and the layaway, not only to the
 * invoice. The refund is NOT part of it: it debits the returns key.
 */
describe('AutoEntryService · cascada de ingreso fuera de la factura (r2 H4)', () => {
  const POSTABLE = new Set(['413505', '414010', '413510', '110505', '417505']);

  /** Restaurant category → 414010; one product without account. */
  const restaurantItem = (base: number) => ({
    products: {
      account_code: null as string | null,
      product_categories: [{ categories: { account_code: '414010' } }],
    },
    product_variants: null,
    base,
  });
  const plainItem = (base: number) => ({
    products: { account_code: null as string | null, product_categories: [] },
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
      resolveForPosting: jest.fn(async (_o: number, key: string) => {
        const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
        return code ? { account_code: code, source: 'default' } : null;
      }),
    };
    const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }) } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      failures as any,
    );
    jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, db, failures };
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

  it('devolución: debita la llave de devoluciones (417505) sin cascada por categoría', async () => {
    const { service, db } = build([restaurantItem(60000), plainItem(40000)]);
    const create = (service as any).createAutoEntry as jest.Mock;
    await service.onRefundCompleted({
      refund_id: 8,
      organization_id: 1,
      store_id: 3,
      amount: 119000,
      tax_amount: 19000,
      subtotal: 100000,
      shipping: 0,
      effective_channel: 'cash',
      refund_method: 'cash',
    });
    const lines = (create.mock.calls[0][0] as any).lines.filter(Boolean);
    expect(lines).toContainEqual(
      expect.objectContaining({ account_code: '417505', debit_amount: 100000, credit_amount: 0 }),
    );
    expect(lines.find((l: any) => l.account_code === '414010')).toBeUndefined();
    expect(db.refund_items.findMany).not.toHaveBeenCalled();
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
      {
        account_code: DEFAULT_ACCOUNT_MAPPINGS['credit_sale.created.revenue'].code,
        description: 'Ingreso venta a crédito',
        debit_amount: 0,
        credit_amount: 100000,
        // S1/S2: the line from the mapping carries its key so postAutoEntry
        // validates the system code's meaning in the store's plan.
        mapping: expect.objectContaining({ key: 'credit_sale.created.revenue' }),
      },
    ]);
    expect(none.db.order_items.findMany).not.toHaveBeenCalled();
  });

  it('r13 H5: un fallo transitorio de lectura se reintenta y conserva la cascada (sin aviso)', async () => {
    const { service, db, failures } = build([restaurantItem(1000)]);
    db.order_items.findMany.mockRejectedValueOnce(new Error('boom'));
    const lines = await resolve(service, {
      organization_id: 1,
      source: { kind: 'order', order_id: 9 },
      revenue_total: 1000,
      default_mapping_key: 'payment.received.revenue',
      label: 'Venta directa',
    });
    expect(lines).toEqual([
      expect.objectContaining({ account_code: '414010', credit_amount: 1000 }),
    ]);
    expect(failures.recordSkip).not.toHaveBeenCalled();
  });

  it('r13 H5: si la lectura de ítems sigue fallando, el asiento no se pierde pero deja aviso con el documento', async () => {
    const { service, db, failures } = build([restaurantItem(1000)]);
    db.order_items.findMany.mockRejectedValue(new Error('boom'));
    const lines = await resolve(service, {
      organization_id: 1,
      store_id: 3,
      source: { kind: 'order', order_id: 9 },
      revenue_total: 1000,
      default_mapping_key: 'payment.received.revenue',
      label: 'Venta directa',
    });
    expect(lines).toEqual([expect.objectContaining({ account_code: '413505', credit_amount: 1000 })]);
    expect(lines.reduce((s: number, l: any) => s + l.credit_amount, 0)).toBe(1000);
    expect(failures.recordSkip).toHaveBeenCalledTimes(1);
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        organization_id: 1,
        store_id: 3,
        source_type: 'payment.received.revenue.fallback',
        source_id: 9,
        cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
        detail: expect.stringContaining('boom'),
      }),
    );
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
    expect((db.order_items.findMany.mock.calls[0] as any[])[0].where).toMatchObject({
      order_id: 12,
      cancelled_at: null,
    });
  });
  describe('r5 H1: venta POS pagada con varios métodos (un payment.received por tramo)', () => {
    const leg = (service: AutoEntryService, share: number) =>
      resolve(service, {
        organization_id: 1,
        store_id: 3,
        source: { kind: 'order', order_id: 77 },
        revenue_total: share,
        default_mapping_key: 'payment.received.revenue',
        label: 'Venta directa',
      });
    const sumByAccount = (legs: any[][]) => {
      const out: Record<string, number> = {};
      for (const line of legs.flat()) {
        out[line.account_code] = (out[line.account_code] ?? 0) + line.credit_amount;
      }
      return out;
    };

    it('categoría 60 y sin cuenta 40, pagado 50 efectivo + 50 tarjeta: queda 60/40', async () => {
      const { service } = build([restaurantItem(60000), plainItem(40000)]);
      const legs = [await leg(service, 50000), await leg(service, 50000)];
      for (const lines of legs) {
        expect(lines.reduce((s: number, l: any) => s + l.credit_amount, 0)).toBe(50000);
      }
      expect(sumByAccount(legs)).toEqual({ '414010': 60000, '413505': 40000 });
    });

    it('categoría 20 y sin cuenta 80, pagado 50 + 50: queda 20/80', async () => {
      const { service } = build([restaurantItem(20000), plainItem(80000)]);
      const legs = [await leg(service, 50000), await leg(service, 50000)];
      expect(sumByAccount(legs)).toEqual({ '414010': 20000, '413505': 80000 });
    });

    it('tramos desiguales (30 + 70) suman el mismo reparto que un solo pago', async () => {
      const { service } = build([restaurantItem(60000), plainItem(40000)]);
      const split = sumByAccount([await leg(service, 30000), await leg(service, 70000)]);
      const single = sumByAccount([await leg(service, 100000)]);
      expect(split).toEqual(single);
      expect(single).toEqual({ '414010': 60000, '413505': 40000 });
    });

    it('los céntimos cuadran en cada tramo y en el total', async () => {
      const { service } = build([restaurantItem(333.33), plainItem(666.67)]);
      const legs = [await leg(service, 333.33), await leg(service, 333.33), await leg(service, 333.34)];
      for (const [i, lines] of legs.entries()) {
        const total = Math.round(lines.reduce((s: number, l: any) => s + l.credit_amount, 0) * 100);
        expect(total).toBe([33333, 33333, 33334][i]);
      }
      const totals = sumByAccount(legs);
      expect(Math.round((totals['414010'] + totals['413505']) * 100)).toBe(100000);
      expect(Math.abs(totals['414010'] - 333.33)).toBeLessThanOrEqual(0.02);
    });
  });

  it('r5 H2: una cuenta de ingreso inutilizable deja aviso en la bandeja de fallos', async () => {
    const { service, failures } = build([
      { ...restaurantItem(60000), products: { account_code: '4135', product_categories: [] } },
      plainItem(40000),
    ]);
    const lines = await resolve(service, {
      organization_id: 1,
      store_id: 3,
      source: { kind: 'order', order_id: 77 },
      revenue_total: 50000,
      default_mapping_key: 'payment.received.revenue',
      label: 'Venta directa',
    });
    expect(lines).toEqual([expect.objectContaining({ account_code: '413505', credit_amount: 50000 })]);
    expect(failures.recordSkip).toHaveBeenCalledTimes(1);
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        organization_id: 1,
        store_id: 3,
        source_type: 'payment.received.revenue.fallback',
        source_id: 77,
        cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
      }),
    );
    expect(failures.recordSkip.mock.calls[0][0].detail).toContain('4135');
  });

  /**
   * r2 H4 — Como contador, quiero que la cuenta de ingreso de un producto se
   * valide al contabilizar con la misma regla que al guardarlo (41/42 sin
   * 4175), y que la cuenta que elegí se respete aunque coincida con la del
   * mapeo. Pasos: un producto guardado antes con 110505 «Caja» → la venta va
   * al ingreso del mapeo con aviso en la bandeja; un producto con 413505
   * elegido a mano → la venta va a 413505 tal cual.
   */
  describe('cuenta de producto al contabilizar (r2 H4)', () => {
    const declared = (code: string, base: number) => ({
      ...plainItem(base),
      products: { account_code: code, product_categories: [] },
    });
    const sale = (service: AutoEntryService) =>
      resolve(service, {
        organization_id: 1,
        store_id: 3,
        source: { kind: 'order', order_id: 78 },
        revenue_total: 100000,
        default_mapping_key: 'payment.received.revenue',
        label: 'Venta directa',
      });

    it.each(['110505', '417505'])('una cuenta %s fuera de 41/42 (o 4175) cae al mapeo con aviso', async (code) => {
      const { service, failures } = build([declared(code, 60000), plainItem(40000)]);
      const lines = await sale(service);
      expect(lines).toEqual([
        expect.objectContaining({ account_code: '413505', credit_amount: 100000, mapping: expect.objectContaining({ key: 'payment.received.revenue' }) }),
      ]);
      expect(failures.recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({ cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK', source_id: 78 }),
      );
      expect(failures.recordSkip.mock.calls[0][0].detail).toContain(`la cuenta de ingreso ${code}`);
      expect(failures.recordSkip.mock.calls[0][0].detail).toContain('41 o 42, sin 4175');
    });

    it('la cuenta elegida igual al default se contabiliza como elección del usuario, sin el chequeo de significado', async () => {
      const { service, failures } = build([declared('413505', 60000), plainItem(40000)]);
      const lines = await sale(service);
      expect(lines).toHaveLength(2);
      const [rest, chosen] = lines;
      expect(rest).toMatchObject({ account_code: '413505', credit_amount: 40000, mapping: { key: 'payment.received.revenue' } });
      expect(chosen).toMatchObject({ account_code: '413505', credit_amount: 60000, description: 'Venta directa (413505)' });
      expect(chosen.mapping).toBeUndefined();
      expect(failures.recordSkip).not.toHaveBeenCalled();
    });
  });

  /**
   * Como contador, quiero que una variante con cuenta inutilizable no tape el
   * producto ni la categoría válidos. Pasos: variante con 110505 «Caja», el
   * producto con 414010 → el ingreso va a 414010 y queda el aviso de la
   * variante en la bandeja.
   */
  describe('la cascada se queda con el primer nivel contabilizable', () => {
    const sale = (service: AutoEntryService) =>
      resolve(service, {
        organization_id: 1,
        store_id: 3,
        source: { kind: 'order', order_id: 79 },
        revenue_total: 100000,
        default_mapping_key: 'payment.received.revenue',
        label: 'Venta directa',
      });

    it('variante inutilizable + producto válido → cuenta del producto, con aviso', async () => {
      const { service, failures } = build([
        {
          products: { account_code: '414010', product_categories: [] },
          product_variants: { account_code: '110505' },
          base: 100000,
        } as any,
      ]);
      const lines = await sale(service);
      expect(lines).toEqual([
        expect.objectContaining({ account_code: '414010', credit_amount: 100000 }),
      ]);
      expect(failures.recordSkip).toHaveBeenCalledTimes(1);
      expect(failures.recordSkip.mock.calls[0][0].detail).toContain('110505');
    });

    it('variante y producto inutilizables + categoría válida → cuenta de la categoría', async () => {
      const { service } = build([
        {
          products: {
            account_code: '4135',
            product_categories: [{ categories: { account_code: '414010', state: 'active' } }],
          },
          product_variants: { account_code: '110505' },
          base: 100000,
        } as any,
      ]);
      const lines = await sale(service);
      expect(lines).toEqual([
        expect.objectContaining({ account_code: '414010', credit_amount: 100000 }),
      ]);
    });

    it('todos los niveles inutilizables → mapeo con aviso (sin cambio)', async () => {
      const { service, failures } = build([
        {
          products: { account_code: '4135', product_categories: [] },
          product_variants: { account_code: '110505' },
          base: 100000,
        } as any,
      ]);
      const lines = await sale(service);
      expect(lines).toEqual([
        expect.objectContaining({ account_code: '413505', credit_amount: 100000 }),
      ]);
      expect(failures.recordSkip).toHaveBeenCalled();
    });
  });
});
