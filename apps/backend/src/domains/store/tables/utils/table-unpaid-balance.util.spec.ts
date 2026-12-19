import { Prisma } from '@prisma/client';
import { VendixHttpException } from 'src/common/errors';
import {
  assertTableSessionSettled,
  blocksCloseWithoutPayment,
  outstandingOrderCents,
  unpaidBalanceMessage,
  UnpaidBalanceOrderReader,
} from './table-unpaid-balance.util';

const d = (v: number) => new Prisma.Decimal(v);

function reader(order: Record<string, unknown> | null) {
  const findFirst = jest.fn().mockResolvedValue(order);
  return { client: { orders: { findFirst } } as unknown as UnpaidBalanceOrderReader, findFirst };
}

const unpaid = {
  state: 'draft',
  grand_total: d(20000),
  remaining_balance: d(0),
  payment_form: '1',
  payments: [],
};

describe('table-unpaid-balance.util · QUI-1313', () => {
  describe('blocksCloseWithoutPayment', () => {
    it('solo con el flag de la tienda encendido', () => {
      expect(blocksCloseWithoutPayment({ restaurant: { block_close_without_payment: true } })).toBe(true);
      expect(blocksCloseWithoutPayment({ restaurant: { block_close_without_payment: false } })).toBe(false);
      expect(blocksCloseWithoutPayment({ restaurant: {} })).toBe(false);
      expect(blocksCloseWithoutPayment(null)).toBe(false);
    });
  });

  describe('outstandingOrderCents', () => {
    it('cuenta sin pagos: falta todo el total', async () => {
      const { client, findFirst } = reader(unpaid);
      await expect(outstandingOrderCents(client, 30)).resolves.toBe(2000000);
      expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 30 } }));
    });

    it('abono parcial: falta lo que queda', async () => {
      const { client } = reader({
        ...unpaid,
        remaining_balance: d(15000),
        payments: [{ state: 'succeeded', amount: d(5000), withheld_amount: d(0) }],
      });
      await expect(outstandingOrderCents(client, 30)).resolves.toBe(1500000);
    });

    it('pagada (o pago con retención que cubre el total): no falta nada', async () => {
      const { client } = reader({
        ...unpaid,
        payments: [{ state: 'succeeded', amount: d(19500), withheld_amount: d(500) }],
      });
      await expect(outstandingOrderCents(client, 30)).resolves.toBe(0);
    });

    it('orden anulada o sin total: no falta nada', async () => {
      await expect(outstandingOrderCents(reader({ ...unpaid, state: 'cancelled' }).client, 30)).resolves.toBe(0);
      await expect(outstandingOrderCents(reader({ ...unpaid, grand_total: d(0) }).client, 30)).resolves.toBe(0);
      await expect(outstandingOrderCents(reader(null).client, 30)).resolves.toBe(0);
    });
  });

  describe('assertTableSessionSettled', () => {
    it('con saldo lanza TABLE_SESSION_UNPAID_BALANCE diciendo cuánto falta', async () => {
      const { client } = reader(unpaid);
      const err = await assertTableSessionSettled(client, { order_id: 30, paid_at: null }, 'close').catch(
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(VendixHttpException);
      const res = (err as VendixHttpException).getResponse() as Record<string, unknown>;
      expect(res.error_code).toBe('TABLE_SESSION_UNPAID_BALANCE');
      expect(res.message).toBe(
        'No se puede cerrar la mesa: falta cobrar $20.000. La tienda no permite cerrar mesas sin pago.',
      );
      expect(res.details).toEqual({ outstanding_amount: 20000 });
      expect((err as VendixHttpException).getStatus()).toBe(409);
    });

    it('una sesión ya marcada pagada pasa sin leer la orden', async () => {
      const { client, findFirst } = reader(unpaid);
      await expect(
        assertTableSessionSettled(client, { order_id: 30, paid_at: new Date() }, 'close'),
      ).resolves.toBeUndefined();
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('saldo en cero pasa', async () => {
      const { client } = reader({ ...unpaid, grand_total: d(0) });
      await expect(
        assertTableSessionSettled(client, { order_id: 30, paid_at: null }, 'release'),
      ).resolves.toBeUndefined();
    });
  });

  it('el mensaje de liberar también dice el monto', () => {
    expect(unpaidBalanceMessage(1250050, 'release')).toBe(
      'No se puede liberar la mesa: su cuenta tiene $12.500,50 por cobrar. La tienda no permite liberar mesas sin pago.',
    );
  });
});
