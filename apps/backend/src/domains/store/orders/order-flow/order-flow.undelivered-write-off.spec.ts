import { Prisma } from '@prisma/client';
import { OrderFlowService } from './order-flow.service';

/**
 * QUI-1127 (review P1) — a partial route delivery that collects «solo lo
 * entregado» removes the undelivered value from the order balance, inside the
 * settle transaction, with an auditable `balance_adjusted` event.
 */
describe('OrderFlowService.writeOffUndeliveredBalanceInTx (QUI-1127)', () => {
  const STORE_ID = 100;
  let service: OrderFlowService;
  let tx: any;
  let historyMock: { record: jest.Mock };

  const order = (overrides: any = {}) => ({
    id: 3000,
    remaining_balance: new Prisma.Decimal(300),
    payment_form: '1',
    stores: { organization_id: 9 },
    ...overrides,
  });

  const writeOff = (amount: number) =>
    service.writeOffUndeliveredBalanceInTx(tx, {
      orderId: 3000,
      storeId: STORE_ID,
      amount,
      userId: 1,
      payload: { dispatch_note_id: 900, return_dispatch_note_id: 901 },
    });

  beforeEach(() => {
    tx = {
      orders: {
        findFirst: jest.fn().mockResolvedValue(order()),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      payments: {
        findMany: jest.fn().mockResolvedValue([{ id: 71 }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    historyMock = { record: jest.fn().mockResolvedValue({}) };
    service = Object.create(OrderFlowService.prototype);
    Object.assign(service as any, {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      orderHistoryService: historyMock,
    });
  });

  it('solo anula la promesa contra entrega cuando ya no queda nada por cobrar', async () => {
    await writeOff(100);
    expect(tx.payments.updateMany).not.toHaveBeenCalled();
    await writeOff(300);
    expect(tx.payments.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [71] }, state: 'pending' },
      data: { state: 'cancelled', updated_at: expect.any(Date) },
    });
  });

  it('drops the balance by the undelivered value (300 → 200) and records it on the order history', async () => {
    await expect(writeOff(100)).resolves.toBe(100);

    expect(tx.orders.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 3000, store_id: STORE_ID } }),
    );
    expect(tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: 3000, store_id: STORE_ID },
      data: { remaining_balance: 200, updated_at: expect.any(Date) },
    });
    // total_paid / grand_total are never written: no money moved.
    const data = tx.orders.updateMany.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('total_paid');
    expect(data).not.toHaveProperty('grand_total');

    expect(historyMock.record).toHaveBeenCalledWith(tx, {
      orderId: 3000,
      storeId: STORE_ID,
      organizationId: 9,
      type: 'balance_adjusted',
      amount: 100,
      source: 'http',
      actorUserId: 1,
      payload: {
        reason: 'partial_delivery_undelivered',
        from_remaining_balance: 300,
        to_remaining_balance: 200,
        dispatch_note_id: 900,
        return_dispatch_note_id: 901,
      },
    });
  });

  it('caps the adjustment at the live balance (never negative)', async () => {
    tx.orders.findFirst.mockResolvedValue(order({ remaining_balance: new Prisma.Decimal(40) }));
    await expect(writeOff(100)).resolves.toBe(40);
    expect(tx.orders.updateMany.mock.calls[0][0].data.remaining_balance).toBe(0);
  });

  it('works in integer cents (0.1 + 0.2 style values)', async () => {
    tx.orders.findFirst.mockResolvedValue(order({ remaining_balance: new Prisma.Decimal('100.30') }));
    await expect(writeOff(0.1)).resolves.toBe(0.1);
    expect(tx.orders.updateMany.mock.calls[0][0].data.remaining_balance).toBe(100.2);
  });

  it('skips credit sales (the debt lives in cartera)', async () => {
    tx.orders.findFirst.mockResolvedValue(order({ payment_form: '2' }));
    await expect(writeOff(100)).resolves.toBe(0);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(historyMock.record).not.toHaveBeenCalled();
  });

  it('is a no-op with a zero amount, an already-settled order or an order of another store', async () => {
    await expect(writeOff(0)).resolves.toBe(0);
    tx.orders.findFirst.mockResolvedValueOnce(order({ remaining_balance: new Prisma.Decimal(0) }));
    await expect(writeOff(100)).resolves.toBe(0);
    tx.orders.findFirst.mockResolvedValueOnce(null);
    await expect(writeOff(100)).resolves.toBe(0);
    expect(tx.orders.updateMany).not.toHaveBeenCalled();
    expect(historyMock.record).not.toHaveBeenCalled();
  });
});
