import { AccountsPayableService } from './accounts-payable.service';
import {
  noGoverningFlow,
  runAsStoreAdmin,
  transactionOf,
} from '../workflows/engine/producers/producers.test-util';

jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(true),
}));

/** El SQL de una llamada a `$queryRaw` (tagged template), en una línea. */
const rawSql = (call: any[]): string =>
  (call[0] as string[]).join('?').replace(/\s+/g, ' ');

/**
 * QUI-714 — las cuotas del plan de una OC pasan a Cuentas por Pagar con lo
 * ya abonado y quedan enlazadas a la suya (D3); lo «programado» del tablero
 * es lo que falta, no el valor original de las cuotas.
 */
describe('AccountsPayableService — cuotas de la OC con abonos (QUI-714)', () => {
  const build = (prisma: any) =>
    new AccountsPayableService(prisma, { emit: jest.fn() } as any);

  describe('upsertPayableForReception: materialización del plan', () => {
    let tx: any;
    let created: number;

    beforeEach(() => {
      created = 900;
      tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        ap_reception_links: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({}),
        },
        accounts_payable: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest
            .fn()
            .mockResolvedValue({ id: 60, original_amount: 500000, balance: 500000 }),
        },
        purchase_order_payment_schedules: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 1,
              scheduled_date: new Date('2026-09-20T00:00:00Z'),
              amount: 250000,
              paid_amount: 100000,
              status: 'partial',
            },
            {
              id: 2,
              scheduled_date: new Date('2026-10-20T00:00:00Z'),
              amount: 250000,
              paid_amount: 0,
              status: 'planned',
            },
          ]),
          update: jest.fn().mockResolvedValue({}),
        },
        ap_payment_schedules: {
          create: jest.fn().mockImplementation(() =>
            Promise.resolve({ id: created++ }),
          ),
        },
      };
    });

    const run = async () => {
      const service = build({ $transaction: (cb: any) => cb(tx) });
      jest
        .spyOn(service as any, 'backfillAdvancePayments')
        .mockResolvedValue(0);
      await service.upsertPayableForReception({
        supplier_id: 8,
        source_id: 503,
        reception_id: 31,
        gross_reception_share: 500000,
        organization_id: 1,
        store_id: 1,
      });
    };

    it('toma las cuotas pendientes (planned y con abono) aún sin enlace, en orden del plan', async () => {
      await run();

      expect(tx.purchase_order_payment_schedules.findMany).toHaveBeenCalledWith({
        where: {
          purchase_order_id: 503,
          status: { in: ['planned', 'partial'] },
          ap_payment_schedule_id: null,
        },
        orderBy: [{ scheduled_date: 'asc' }, { id: 'asc' }],
      });
    });

    it('bloquea la orden antes de leer nada (mismo orden que el pago de la OC)', async () => {
      await run();

      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(rawSql(tx.$queryRaw.mock.calls[0])).toContain(
        'FROM purchase_orders WHERE id = ? FOR NO KEY UPDATE',
      );
      expect(tx.$queryRaw.mock.calls[0][1]).toBe(503);
      const lockOrder = tx.$queryRaw.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(
        tx.ap_reception_links.findUnique.mock.invocationCallOrder[0],
      );
      expect(lockOrder).toBeLessThan(
        tx.purchase_order_payment_schedules.findMany.mock.invocationCallOrder[0],
      );
    });

    it('la cuota de CxP nace con lo ya abonado y sigue programada', async () => {
      await run();

      expect(tx.ap_payment_schedules.create).toHaveBeenNthCalledWith(1, {
        data: {
          accounts_payable_id: 60,
          scheduled_date: new Date('2026-09-20T00:00:00Z'),
          amount: 250000,
          paid_amount: 100000,
          status: 'scheduled',
        },
      });
      expect(tx.ap_payment_schedules.create.mock.calls[1][0].data.paid_amount).toBe(0);
    });

    it('enlaza cada cuota de la OC con la suya; la parcial conserva su estado', async () => {
      await run();

      const updates = tx.purchase_order_payment_schedules.update.mock.calls.map(
        (c: any[]) => c[0],
      );
      expect(updates[0].where).toEqual({ id: 1 });
      expect(updates[0].data.ap_payment_schedule_id).toBe(900);
      expect(updates[0].data.status).toBeUndefined();
      expect(updates[0].data.materialized_at).toBeInstanceOf(Date);
      expect(updates[1].where).toEqual({ id: 2 });
      expect(updates[1].data.ap_payment_schedule_id).toBe(901);
      expect(updates[1].data.status).toBe('materialized');
    });
  });

  describe('registerPayment desde CxP: orden de bloqueo', () => {
    const build2 = (source: { source_type: string; source_id: number | null }) => {
      const ap = {
        id: 60,
        store_id: 11,
        organization_id: 3,
        supplier_id: 8,
        balance: 500000,
        paid_amount: 0,
        original_amount: 500000,
        status: 'open',
        document_number: 'F-1',
        ...source,
      };
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        ap_payments: {
          create: jest
            .fn()
            .mockResolvedValue({ id: 31, amount: 100000, payment_date: new Date() }),
        },
        accounts_payable: {
          update: jest.fn().mockResolvedValue({ ...ap, status: 'partial' }),
        },
        purchase_order_payments: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 77 }),
          aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 100000 } }),
        },
        purchase_orders: {
          findUnique: jest.fn().mockResolvedValue({ total_amount: 500000 }),
          update: jest.fn().mockResolvedValue({}),
        },
      };
      const prisma = {
        ...noGoverningFlow(),
        $transaction: transactionOf(tx),
        accounts_payable: { findFirst: jest.fn().mockResolvedValue(ap) },
      };
      return { tx, service: build(prisma) };
    };
    const dto = { amount: 100000, payment_method: 'transfer' };

    it('una CxP de una OC bloquea primero la orden y luego toca la CxP', async () => {
      const { tx, service } = build2({ source_type: 'purchase_order', source_id: 503 });

      await runAsStoreAdmin(() => service.registerPayment(60, dto as never, 7));

      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(rawSql(tx.$queryRaw.mock.calls[0])).toContain(
        'FROM purchase_orders WHERE id = ? FOR NO KEY UPDATE',
      );
      expect(tx.$queryRaw.mock.calls[0][1]).toBe(503);
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.accounts_payable.update.mock.invocationCallOrder[0],
      );
    });

    it('una CxP manual no bloquea ninguna orden', async () => {
      const { tx, service } = build2({ source_type: 'manual', source_id: null });

      await runAsStoreAdmin(() => service.registerPayment(60, dto as never, 7));

      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.accounts_payable.update).toHaveBeenCalled();
    });
  });

  it('getDashboard: lo programado descuenta lo ya abonado a las cuotas', async () => {
    const aggregate = (sum: Record<string, number>, count = 0) =>
      jest.fn().mockResolvedValue({ _sum: sum, _count: count });
    const prisma = {
      accounts_payable: {
        aggregate: jest
          .fn()
          .mockResolvedValueOnce({ _sum: { balance: 0 }, _count: 0 })
          .mockResolvedValueOnce({ _sum: { balance: 0 }, _count: 0 }),
      },
      ap_payment_schedules: {
        aggregate: aggregate({ amount: 500000, paid_amount: 100000 }, 2),
      },
      ap_payments: { aggregate: aggregate({ amount: 0 }) },
    };

    const out = await build(prisma).getDashboard();

    expect(out.total_scheduled).toEqual({ amount: 400000, count: 2 });
  });
});
