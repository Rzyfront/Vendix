import { AutoEntryService } from './auto-entry.service';

/**
 * R9 · DT-76 — retención tardía en compras.
 *  - Pago de la compra que la descuenta: DR 2205 (monto cancelado) = CR banco
 *    (neto) + CR 2365xx (retención).
 *  - Retención asumida por la empresa: DR 5315 = CR 2365xx.
 */
describe('AutoEntryService — retención tardía en compras (R9 · DT-76)', () => {
  const MAPPINGS: Record<string, string> = {
    'purchase_order.payment.accounts_payable': '2205',
    'purchase_order.payment.cash_bank': '1110',
    'purchase_order.payment.supplier_advance': '133005',
    'withholding.practiced.retefuente_payable': '236525',
    'withholding.late_absorbed.expense': '5315',
    'ap.payment.accounts_payable': '2205',
    'ap.payment.cash_bank': '1110',
  };

  const LINE = {
    withholding_type: 'retefuente' as const,
    concept_code: 'COMPRAS',
    concept_id: 3,
    rate: 0.025,
    base: 1_000_000,
    amount: 25_000,
    role: 'practiced' as const,
    account_role: 'withholding.practiced.retefuente_payable',
  };

  const build = () => {
    const prisma = {
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      // Sin recepciones ni cuenta por pagar de origen: la entidad vigente.
      withoutScope: () => ({
        accounts_payable: { findFirst: jest.fn().mockResolvedValue(null) },
        purchase_order_receptions: { findMany: jest.fn().mockResolvedValue([]) },
      }),
    };
    const mapping = {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        MAPPINGS[key] ? { account_code: MAPPINGS[key], source: 'default' } : null,
      ),
    };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const create = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    return { service, create };
  };

  const byAccount = (lines: any[]) =>
    Object.fromEntries(
      lines
        .filter(Boolean)
        .map((l) => [l.account_code, [l.debit_amount, l.credit_amount]]),
    );

  it('el pago que descuenta la retención: DR 2205 bruto = CR banco neto + CR 236525', async () => {
    const { service, create } = build();

    await service.onPurchaseOrderPayment({
      purchase_order_id: 100,
      payment_id: 77,
      organization_id: 1,
      store_id: 1,
      amount: 1_190_000,
      payment_method: 'cash',
      withholding_breakdown: [LINE],
    });

    const { lines, source_type } = create.mock.calls[0][0];
    expect(source_type).toBe('purchase_order.payment');
    expect(byAccount(lines)).toEqual({
      '2205': [1_190_000, 0],
      '1110': [0, 1_165_000],
      '236525': [0, 25_000],
    });
  });

  it('sin retención el asiento del pago queda como antes', async () => {
    const { service, create } = build();

    await service.onPurchaseOrderPayment({
      purchase_order_id: 100,
      organization_id: 1,
      store_id: 1,
      amount: 500_000,
      payment_method: 'cash',
    });

    expect(byAccount(create.mock.calls[0][0].lines)).toEqual({
      '2205': [500_000, 0],
      '1110': [0, 500_000],
    });
  });

  it('retención asumida: DR 5315 = CR 236525, idempotente por la fila tardía', async () => {
    const { service, create } = build();

    await service.onLateWithholdingAbsorbed({
      late_withholding_id: 9,
      purchase_order_id: 100,
      organization_id: 1,
      store_id: 1,
      amount: 25_000,
      withholding_breakdown: [LINE],
    });

    const call = create.mock.calls[0][0];
    expect(call).toMatchObject({
      source_type: 'withholding.late_absorbed',
      source_id: 9,
    });
    expect(byAccount(call.lines)).toEqual({
      '5315': [25_000, 0],
      '236525': [0, 25_000],
    });
  });

  it('pago desde Cartera que descuenta la retención: DR 2205 = CR banco neto + CR 236525', async () => {
    const { service, create } = build();

    await service.onApPaymentRegistered({
      ap_id: 9,
      ap_payment_id: 31,
      organization_id: 1,
      store_id: 1,
      amount: 1_190_000,
      user_id: 5,
      withholding_breakdown: [LINE],
    });

    expect(byAccount(create.mock.calls[0][0].lines)).toEqual({
      '2205': [1_190_000, 0],
      '1110': [0, 1_165_000],
      '236525': [0, 25_000],
    });
  });
});
