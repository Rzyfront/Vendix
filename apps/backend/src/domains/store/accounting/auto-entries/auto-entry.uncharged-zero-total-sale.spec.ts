import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1307 (PR #1981 r2 MAJOR-1) — a $0 order (100 % coupon) closed WITHOUT a
 * payment from the order detail. The same sale charged in the POS keeps a $0
 * payment whose `payment.received` books DR discount / CR revenue; here there
 * is no payment, so `order.zero_total_sale` books the same direct-sale lines
 * keyed by the order, never twice, and the $0 invoice that follows sees the
 * sale as already recognized.
 */
describe('AutoEntryService.onZeroTotalSale — venta de $0 cerrada sin cobro (QUI-1307)', () => {
  const MAPPINGS: Record<string, string> = {
    'payment.received.cash': '110505',
    'payment.received.revenue': '413595',
    'payment.received.vat_payable': '240802',
    'payment.received.sales_discount': '417505',
    'payment.received.tip_payable': '238005',
  };

  const sale = {
    order_id: 1,
    organization_id: 6,
    store_id: 10,
    order_number: 'POS-1',
    subtotal_amount: 157000,
    tax_amount: 0,
    discount_amount: 157000,
  };

  const build = (opts: { existing?: { id: number } | null; invoice?: { id: number } | null } = {}) => {
    const entries = {
      // 1st: is the zero-total sale already booked? 2nd: credit sale lookup.
      findFirst: jest
        .fn()
        .mockResolvedValueOnce(opts.existing ?? null)
        .mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    };
    const unscoped = {
      accounting_entries: entries,
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      payments: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const prisma = {
      invoices: { findFirst: jest.fn().mockResolvedValue(opts.invoice ?? null) },
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      withoutScope: jest.fn().mockReturnValue(unscoped),
    };
    const mapping = {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        MAPPINGS[key] ? { account_code: MAPPINGS[key], source: 'default' } : null,
      ),
      resolve: jest.fn(async ({ mapping_key }: { mapping_key: string }) =>
        MAPPINGS[mapping_key] ? { account_code: MAPPINGS[mapping_key] } : null,
      ),
    };
    const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      failures as any,
    );
    const create = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    return { service, create, failures, entries, unscoped };
  };

  it('asienta DR descuento / CR ingreso con la orden como origen, sin línea de caja, y cuadra', async () => {
    const { service, create } = build();

    await service.onZeroTotalSale(sale);

    expect(create).toHaveBeenCalledTimes(1);
    const entry = create.mock.calls[0][0] as any;
    expect(entry).toEqual(
      expect.objectContaining({
        source_type: 'order.zero_total_sale',
        source_id: 1,
        organization_id: 6,
        store_id: 10,
        description: 'Venta sin cobro #1 - Orden POS-1',
      }),
    );
    const lines = entry.lines.filter(Boolean);
    expect(lines).toEqual([
      expect.objectContaining({ account_code: '417505', debit_amount: 157000, credit_amount: 0 }),
      expect.objectContaining({ account_code: '413595', debit_amount: 0, credit_amount: 157000 }),
    ]);
    const debit = lines.reduce((sum: number, l: any) => sum + Number(l.debit_amount), 0);
    const credit = lines.reduce((sum: number, l: any) => sum + Number(l.credit_amount), 0);
    expect(debit).toBe(credit);
  });

  it('no duplica: si la orden ya tiene el asiento de la venta sin cobro, no crea otro', async () => {
    const { service, create, entries } = build({ existing: { id: 55 } });

    const result = await service.onZeroTotalSale(sale);

    expect(result).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(entries.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organization_id: 6, source_type: 'order.zero_total_sale', source_id: 1 },
      }),
    );
  });

  it('con una factura viva no asienta: la factura reconoce la venta', async () => {
    const { service, create } = build({ invoice: { id: 9 } });

    const result = await service.onZeroTotalSale(sale);

    expect(result).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('una venta sin valor («Sin costo») no asienta y deja el rastro del omitido', async () => {
    const { service, create, failures } = build();

    const result = await service.onZeroTotalSale({
      ...sale,
      subtotal_amount: 0,
      discount_amount: 0,
    });

    expect(result).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: 'order.zero_total_sale',
        source_id: 1,
        cause: 'SKIPPED_ZERO_AMOUNT',
      }),
    );
  });

  it('el cobro POS del mismo cupón conserva sus líneas de venta en el mismo orden', async () => {
    const { service, create } = build();

    await service.onPaymentReceived({
      payment_id: 901,
      order_id: 1,
      organization_id: 6,
      store_id: 10,
      order_number: 'POS-1',
      payment_method: 'Efectivo',
      amount: 0,
      subtotal_amount: 157000,
      tax_amount: 0,
      discount_amount: 157000,
    });

    const lines = (create.mock.calls[0][0] as any).lines.filter(Boolean);
    expect(lines.map((l: any) => l.account_code)).toEqual(['110505', '417505', '413595']);
    expect((create.mock.calls[0][0] as any).source_type).toBe('payment.received');
  });

  it('cuenta como venta reconocida, así la factura de $0 de esa orden no la asienta otra vez', async () => {
    const { service, unscoped } = build();
    expect(
      AutoEntryService.recognizesSale({
        source_type: 'order.zero_total_sale',
        description: 'Venta sin cobro #1 - Orden POS-1',
      }),
    ).toBe(true);

    unscoped.invoices.findFirst.mockResolvedValue({
      order_id: 1,
      invoice_type: 'sales_invoice',
      total_amount: 0,
    });
    unscoped.accounting_entries.findMany.mockResolvedValue([
      {
        id: 70,
        source_type: 'order.zero_total_sale',
        source_id: 1,
        description: 'Venta sin cobro #1 - Orden POS-1',
        total_credit: 157000,
        accounting_entry_lines: [
          {
            description: 'Descuento en venta - Orden POS-1',
            debit_amount: 157000,
            credit_amount: 0,
            account: { code: '417505' },
          },
          {
            description: 'Venta directa - Orden POS-1',
            debit_amount: 0,
            credit_amount: 157000,
            account: { code: '413595' },
          },
        ],
      },
    ]);

    const prior = await (service as any).findPriorSaleRecognition({
      invoice_id: 300,
      organization_id: 6,
      invoice_total: 0,
      store_id: 10,
    });

    expect(unscoped.accounting_entries.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            { source_type: 'order.zero_total_sale', source_id: 1 },
          ]),
        }),
      }),
    );
    expect(prior).toEqual(
      expect.objectContaining({ order_id: 1, entry_ids: [70], covered: true }),
    );
  });
});
