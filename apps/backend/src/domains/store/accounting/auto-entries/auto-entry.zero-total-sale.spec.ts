import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1160 — a "Sin costo" service sold at $0 moves no money and recognizes
 * no revenue: `payment.received` must not post an entry whose lines are all
 * zero. A 100 % coupon is NOT that case (it carries subtotal and discount) and
 * keeps its DR discount / CR revenue entry.
 */
describe('AutoEntryService.onPaymentReceived — venta de $0 (QUI-1160)', () => {
  const MAPPINGS: Record<string, string> = {
    'payment.received.cash': '110505',
    'payment.received.revenue': '413595',
    'payment.received.vat_payable': '240802',
    'payment.received.sales_discount': '417505',
  };

  const build = () => {
    const prisma = {
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      withoutScope: jest.fn().mockReturnValue({
        accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
    };
    const mapping = {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        MAPPINGS[key]
          ? { account_code: MAPPINGS[key], source: 'default' }
          : null,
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
    return { service, create, failures };
  };

  it('el cobro de un servicio «Sin costo» no postea asiento y deja el rastro del omitido', async () => {
    const { service, create, failures } = build();

    const result = await service.onPaymentReceived({
      payment_id: 900,
      organization_id: 6,
      store_id: 10,
      order_number: 'POS-0900',
      payment_method: 'Efectivo',
      amount: 0,
      subtotal_amount: 0,
      tax_amount: 0,
      discount_amount: 0,
    });

    expect(result).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: 'payment.received',
        source_id: 900,
        cause: 'SKIPPED_ZERO_AMOUNT',
      }),
    );
  });

  it('un cupón del 100 % conserva su asiento DR descuento / CR ingreso', async () => {
    const { service, create, failures } = build();

    await service.onPaymentReceived({
      payment_id: 901,
      organization_id: 6,
      store_id: 10,
      order_number: 'POS-0901',
      payment_method: 'Efectivo',
      amount: 0,
      subtotal_amount: 100000,
      tax_amount: 0,
      discount_amount: 100000,
    });

    expect(failures.recordSkip).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    const lines = (create.mock.calls[0][0] as any).lines.filter(Boolean);
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account_code: '417505',
          debit_amount: 100000,
        }),
        expect.objectContaining({
          account_code: '413595',
          credit_amount: 100000,
        }),
      ]),
    );
  });

  it('un cobro con valor se asienta como siempre', async () => {
    const { service, create, failures } = build();

    await service.onPaymentReceived({
      payment_id: 902,
      organization_id: 6,
      store_id: 10,
      payment_method: 'Efectivo',
      amount: 50000,
      subtotal_amount: 50000,
      tax_amount: 0,
      discount_amount: 0,
    });

    expect(failures.recordSkip).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });
});
