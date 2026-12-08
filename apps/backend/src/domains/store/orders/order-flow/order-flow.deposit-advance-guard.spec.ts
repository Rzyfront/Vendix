import { OrderFlowService } from './order-flow.service';
import { assertNoLiveDepositAdvance, hasLiveDepositAdvance } from './utils/deposit-advance-guard.util';

/**
 * Paquete estaciones (P2-1): an order that still carries the consumable deposit of a booking or an attention
 * as a payment (`RSV-<id>-ADVANCE-n` / `SVC-<id>-ADVANCE-n`) is not cancelled from Órdenes: the deposit would
 * become an "unknown method" refund while its ledger still holds it.
 */
describe('OrderFlowService — assertNoLiveDepositAdvance', () => {
  const build = (payments: Array<{ id: number; transaction_id: string | null }>, applied: number[] = []) => {
    const prisma: any = {
      payments: { findMany: jest.fn(async () => payments) },
      service_deposits: { findMany: jest.fn(async () => applied.map((payment_id) => ({ payment_id }))) },
    };
    const service = new OrderFlowService(
      prisma, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any,
    );
    return { service, prisma };
  };

  it('rechaza cancelar desde Órdenes la orden de una reserva con su anticipo sin reconocer y manda a la reserva', async () => {
    const { service } = build([{ id: 31, transaction_id: 'RSV-77-ADVANCE-1' }]);
    await expect(service.assertNoLiveDepositAdvance(900)).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001' }),
    });
  });

  it('un anticipo ya reconocido (fila applied) no bloquea la cancelación', async () => {
    const { service } = build([{ id: 31, transaction_id: 'SVC-12-ADVANCE-2' }], [31]);
    await expect(service.assertNoLiveDepositAdvance(900)).resolves.toBeUndefined();
  });

  it('regresión: una orden sin pagos de anticipo se cancela como siempre', async () => {
    const { service, prisma } = build([{ id: 40, transaction_id: 'POS-ABC-ADVANCE-X' }]);
    await expect(service.assertNoLiveDepositAdvance(900)).resolves.toBeUndefined();
    expect(prisma.service_deposits.findMany).not.toHaveBeenCalled();
  });

  describe('with the payments the caller already read (cancel-payment, refunds)', () => {
    const prisma: any = { payments: { findMany: jest.fn() }, service_deposits: { findMany: jest.fn(async () => []) } };

    it('a live advance among the known payments blocks without reading the payments again', async () => {
      await expect(assertNoLiveDepositAdvance(prisma, 900, undefined, [
        { id: 1, state: 'succeeded', transaction_id: 'PAY-1' },
        { id: 2, state: 'succeeded', transaction_id: 'SVC-12-ADVANCE-1' },
      ])).rejects.toMatchObject({ response: expect.objectContaining({ error_code: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001', details: { payment_ids: [2] } }) });
      expect(prisma.payments.findMany).not.toHaveBeenCalled();
    });

    it('includeRecognized: a recognized advance also blocks payment void / refund, without reading the ledger', async () => {
      await expect(assertNoLiveDepositAdvance(prisma, 900, undefined, [
        { id: 2, state: 'succeeded', transaction_id: 'SVC-12-ADVANCE-1' },
      ], { includeRecognized: true })).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001', details: { payment_ids: [2] } }),
      });
      await expect(assertNoLiveDepositAdvance(prisma, 900, undefined, [
        { id: 1, state: 'succeeded', transaction_id: 'PAY-1' },
      ], { includeRecognized: true })).resolves.toBeUndefined();
    });

    it('a cancelled advance or ordinary payments never block', async () => {
      await expect(assertNoLiveDepositAdvance(prisma, 900, undefined, [
        { id: 1, state: 'succeeded', transaction_id: 'PAY-1' },
        { id: 2, state: 'cancelled', transaction_id: 'RSV-7-ADVANCE-1' },
      ])).resolves.toBeUndefined();
    });
  });
});

describe('hasLiveDepositAdvance (feeds canRefund)', () => {
  const prismaOf = (applied: number[]): any => ({
    payments: { findMany: jest.fn() },
    service_deposits: { findMany: jest.fn(async () => applied.map((payment_id) => ({ payment_id }))) },
  });

  it('P3-3: true for a succeeded advance without applied row, false once recognized or without advances', async () => {
    const live = [{ id: 31, state: 'succeeded', transaction_id: 'RSV-77-ADVANCE-1' }];
    expect(await hasLiveDepositAdvance(prismaOf([]), 900, live)).toBe(true);
    expect(await hasLiveDepositAdvance(prismaOf([31]), 900, live)).toBe(false);
    expect(await hasLiveDepositAdvance(prismaOf([]), 900, [{ id: 40, state: 'succeeded', transaction_id: 'POS-1' }])).toBe(false);
  });
});
