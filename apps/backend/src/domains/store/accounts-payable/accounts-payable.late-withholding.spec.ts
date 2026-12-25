import { AccountsPayableService } from './accounts-payable.service';

/**
 * R9 · DT-76 — pagar desde Cartera (CxP) la cuenta de una compra aplica la
 * misma regla que pagar desde la orden: la retención pendiente se descuenta
 * del pago y viaja al asiento.
 */
describe('AccountsPayableService — retención tardía al pagar la CxP de una compra (R9)', () => {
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

  const build = (deduction: { withholding_amount: number; lines: unknown[] }) => {
    const tx = {
      // El bloqueo de la cuenta devuelve su saldo; el de la orden y las cuotas, nada.
      $queryRaw: jest.fn((sql: TemplateStringsArray) =>
        Promise.resolve(
          sql.join('?').includes('FROM accounts_payable')
            ? [{ original_amount: 1_190_000, paid_amount: 0, balance: 1_190_000, status: 'open' }]
            : [],
        ),
      ),
      ap_payments: { create: jest.fn().mockResolvedValue({ id: 31, amount: 1_190_000, payment_date: new Date() }) },
      accounts_payable: { update: jest.fn().mockResolvedValue({ id: 9, status: 'paid' }) },
      purchase_order_payments: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 77 }),
        update: jest.fn().mockResolvedValue({}),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 1_190_000 } }),
      },
      purchase_orders: {
        findUnique: jest.fn().mockResolvedValue({ total_amount: 1_190_000 }),
        update: jest.fn().mockResolvedValue({}),
      },
      workflow_definitions: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma = {
      accounts_payable: {
        findFirst: jest.fn().mockResolvedValue({
          id: 9,
          organization_id: 1,
          store_id: 2,
          supplier_id: 7,
          source_type: 'purchase_order',
          source_id: 100,
          original_amount: 1_190_000,
          paid_amount: 0,
          balance: 1_190_000,
          status: 'open',
          document_number: 'OC-100',
        }),
      },
      $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)),
    };
    const emitter = { emit: jest.fn() };
    const late = {
      applyOnPaymentInTx: jest.fn().mockResolvedValue({
        ...deduction,
        late_withholding_ids: deduction.withholding_amount > 0 ? [1] : [],
      }),
      auditPaymentDeduction: jest.fn().mockResolvedValue(undefined),
    };
    const service = new AccountsPayableService(prisma as any, emitter as any, late as any);
    return { service, tx, emitter, late };
  };

  it('descuenta la retención en el pago espejado de la compra y la manda al asiento', async () => {
    const { service, tx, emitter, late } = build({ withholding_amount: 25_000, lines: [LINE] });

    const result = await service.registerPayment(9, { amount: 1_190_000, payment_method: 'transfer' } as any, 5);

    expect(late.applyOnPaymentInTx).toHaveBeenCalledWith(tx, {
      organization_id: 1,
      purchase_order_id: 100,
      supplier_id: 7,
      payment_id: 77,
      payment_amount: 1_190_000,
    });
    expect(tx.purchase_order_payments.update).toHaveBeenCalledWith({
      where: { id: 77 },
      data: { withholding_amount: 25_000 },
    });
    expect(result.withholding_amount).toBe(25_000);
    expect(late.auditPaymentDeduction).toHaveBeenCalledWith(
      expect.objectContaining({ late_withholding_ids: [1] }),
      { purchase_order_id: 100, payment_id: 31 },
    );
    expect(emitter.emit).toHaveBeenCalledWith(
      'ap.payment_registered',
      expect.objectContaining({ amount: 1_190_000, withholding_breakdown: [LINE] }),
    );
  });

  it('sin retención tardía el pago y su evento quedan como antes', async () => {
    const { service, tx, emitter } = build({ withholding_amount: 0, lines: [] });

    await service.registerPayment(9, { amount: 500_000, payment_method: 'transfer' } as any, 5);

    expect(tx.purchase_order_payments.update).not.toHaveBeenCalled();
    const [, payload] = emitter.emit.mock.calls.find((c: any[]) => c[0] === 'ap.payment_registered')!;
    expect(payload).not.toHaveProperty('withholding_breakdown');
  });
});
