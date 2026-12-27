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
        // El bloqueo de la cuenta devuelve su saldo vigente.
        $queryRaw: jest.fn((sql: TemplateStringsArray, ..._values: unknown[]): Promise<any[]> =>
          Promise.resolve(
            sql.join('?').includes('FROM accounts_payable') ? [ap] : [],
          ),
        ),
        ap_payments: {
          create: jest
            .fn()
            .mockResolvedValue({ id: 31, amount: 100000, payment_date: new Date() }),
        },
        accounts_payable: {
          update: jest.fn().mockResolvedValue({ ...ap, status: 'partial' }),
          // Nada castigado en la compra.
          aggregate: jest.fn().mockResolvedValue({ _sum: { balance: null } }),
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
        purchase_order_payment_allocations: {
          createMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        purchase_order_payment_schedules: {
          update: jest.fn().mockResolvedValue({}),
        },
        ap_payment_schedules: {
          findFirst: jest.fn().mockResolvedValue(null),
          findUnique: jest
            .fn()
            .mockImplementation(({ where }: any) =>
              Promise.resolve({ id: where.id, amount: 250000, status: 'scheduled' }),
            ),
          update: jest.fn().mockResolvedValue({}),
        },
      };
      const prisma = {
        ...noGoverningFlow(),
        $transaction: transactionOf(tx),
        accounts_payable: { findFirst: jest.fn().mockResolvedValue(ap) },
      };
      return { ap, tx, service: build(prisma) };
    };
    const dto = { amount: 100000, payment_method: 'transfer' };

    it('una CxP de una OC bloquea primero la orden y luego toca la CxP', async () => {
      const { tx, service } = build2({ source_type: 'purchase_order', source_id: 503 });

      await runAsStoreAdmin(() => service.registerPayment(60, dto as never, 7));

      // 1.º la orden; 2.º la cuenta; 3.º las cuotas del plan (QUI-1087).
      expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
      expect(rawSql(tx.$queryRaw.mock.calls[1])).toContain(
        'FROM accounts_payable WHERE id = ? FOR NO KEY UPDATE',
      );
      expect(rawSql(tx.$queryRaw.mock.calls[0])).toContain(
        'FROM purchase_orders WHERE id = ? FOR NO KEY UPDATE',
      );
      expect(tx.$queryRaw.mock.calls[0][1]).toBe(503);
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.accounts_payable.update.mock.invocationCallOrder[0],
      );
    });

    describe('QUI-1087 (D12): el pago se aplica a la cuota más antigua', () => {
      const plan = () => [
        {
          id: 1,
          scheduled_date: new Date('2026-11-01T00:00:00Z'),
          amount: 250000,
          paid_amount: 0,
          status: 'materialized',
          ap_payment_schedule_id: 900,
        },
        {
          id: 2,
          scheduled_date: new Date('2026-12-01T00:00:00Z'),
          amount: 250000,
          paid_amount: 0,
          status: 'materialized',
          ap_payment_schedule_id: 901,
        },
      ];
      const withPlan = (rows: any[]) => {
        const built = build2({ source_type: 'purchase_order', source_id: 503 });
        built.tx.$queryRaw
          .mockResolvedValueOnce([]) // bloqueo de la orden
          .mockResolvedValueOnce([built.ap]) // bloqueo de la cuenta
          .mockResolvedValueOnce(rows); // cuotas FOR UPDATE
        return built;
      };
      const pay = (service: AccountsPayableService, amount: number) =>
        runAsStoreAdmin(() =>
          service.registerPayment(60, { amount, payment_method: 'transfer' } as never, 7),
        );

      it('salda la cuota pendiente más antigua y deja el vínculo pago ↔ cuota en el pago de la OC', async () => {
        const { tx, service } = withPlan(plan());

        await pay(service, 250000);

        expect(rawSql(tx.$queryRaw.mock.calls[2])).toContain(
          'FROM purchase_order_payment_schedules WHERE purchase_order_id = ? ORDER BY scheduled_date ASC, id ASC FOR UPDATE',
        );
        expect(tx.$queryRaw.mock.calls[2][1]).toBe(503);
        expect(tx.purchase_order_payment_allocations.createMany).toHaveBeenCalledWith({
          data: [{ purchase_order_payment_id: 77, payment_schedule_id: 1, amount: 250000 }],
        });
        expect(tx.purchase_order_payment_schedules.update).toHaveBeenCalledTimes(1);
        expect(tx.purchase_order_payment_schedules.update).toHaveBeenCalledWith({
          where: { id: 1 },
          data: { paid_amount: 250000, status: 'paid' },
        });
        // La cuota de CxP enlazada queda procesada: CxP y OC coinciden.
        expect(tx.ap_payment_schedules.update).toHaveBeenCalledTimes(1);
        const apUpdate = tx.ap_payment_schedules.update.mock.calls[0][0];
        expect(apUpdate.where).toEqual({ id: 900 });
        expect(apUpdate.data).toMatchObject({ paid_amount: 250000, status: 'processed' });
      });

      it('lo que sobra pasa a la cuota siguiente como abono parcial', async () => {
        const { tx, service } = withPlan(plan());

        await pay(service, 300000);

        expect(tx.purchase_order_payment_allocations.createMany).toHaveBeenCalledWith({
          data: [
            { purchase_order_payment_id: 77, payment_schedule_id: 1, amount: 250000 },
            { purchase_order_payment_id: 77, payment_schedule_id: 2, amount: 50000 },
          ],
        });
        expect(tx.purchase_order_payment_schedules.update).toHaveBeenCalledWith({
          where: { id: 2 },
          data: { paid_amount: 50000, status: 'partial' },
        });
        const apUpdates = tx.ap_payment_schedules.update.mock.calls.map((c: any[]) => c[0]);
        expect(apUpdates[1]).toEqual({ where: { id: 901 }, data: { paid_amount: 50000 } });
      });

      it('una cuota con abono previo recibe primero lo que le falta; la pagada no recibe nada', async () => {
        const rows: any[] = plan();
        rows[0].paid_amount = 200000;
        rows[0].status = 'partial';
        rows.unshift({
          id: 9,
          scheduled_date: new Date('2026-10-01T00:00:00Z'),
          amount: 100000,
          paid_amount: 100000,
          status: 'paid',
          ap_payment_schedule_id: 899,
        });
        const { tx, service } = withPlan(rows);

        await pay(service, 100000);

        expect(tx.purchase_order_payment_allocations.createMany).toHaveBeenCalledWith({
          data: [
            { purchase_order_payment_id: 77, payment_schedule_id: 1, amount: 50000 },
            { purchase_order_payment_id: 77, payment_schedule_id: 2, amount: 50000 },
          ],
        });
      });

      it('una OC sin plan de cuotas registra el pago igual que hoy, sin vínculos', async () => {
        const { tx, service } = withPlan([]);

        await pay(service, 100000);

        expect(tx.purchase_order_payment_allocations.createMany).not.toHaveBeenCalled();
        expect(tx.ap_payment_schedules.update).not.toHaveBeenCalled();
        expect(tx.purchase_order_payments.create).toHaveBeenCalledTimes(1);
        expect(tx.accounts_payable.update).toHaveBeenCalled();
      });
    });

    it('una CxP manual no bloquea ninguna orden', async () => {
      const { tx, service } = build2({ source_type: 'manual', source_id: null });

      await runAsStoreAdmin(() => service.registerPayment(60, dto as never, 7));

      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(rawSql(tx.$queryRaw.mock.calls[0])).not.toContain('purchase_orders');
      expect(tx.accounts_payable.update).toHaveBeenCalled();
    });

    // QUI-1382 — la nota de ajuste entró entre la primera lectura y el pago.
    it('una nota de ajuste simultánea no se pierde: el saldo sale del valor vigente', async () => {
      const { ap, tx, service } = build2({ source_type: 'support_document', source_id: 9 });
      tx.$queryRaw.mockResolvedValueOnce([
        { ...ap, original_amount: 250000, balance: 250000 },
      ]);

      await runAsStoreAdmin(() => service.registerPayment(60, dto as never, 7));

      expect(tx.accounts_payable.update).toHaveBeenCalledWith({
        where: { id: 60 },
        data: { paid_amount: 100000, balance: 150000, status: 'partial' },
      });
    });

    it('si la nota dejó menos saldo que el pago, no se registra', async () => {
      const { ap, tx, service } = build2({ source_type: 'support_document', source_id: 9 });
      tx.$queryRaw.mockResolvedValueOnce([
        { ...ap, original_amount: 50000, balance: 50000 },
      ]);

      await expect(
        runAsStoreAdmin(() => service.registerPayment(60, dto as never, 7)),
      ).rejects.toThrow('excede el saldo pendiente ($50000)');
      expect(tx.ap_payments.create).not.toHaveBeenCalled();
      expect(tx.accounts_payable.update).not.toHaveBeenCalled();
    });
  });

  it('getDashboard: lo programado descuenta lo ya abonado a las cuotas', async () => {
    const prisma = {
      accounts_payable: {
        aggregate: jest
          .fn()
          .mockResolvedValue({ _sum: { balance: 0 }, _count: 0 }),
      },
      ap_payment_schedules: {
        findMany: jest.fn().mockResolvedValue(
          [100000, 0].map((paid_amount, i) => ({
            id: i + 1,
            scheduled_date: new Date('2026-09-20T00:00:00Z'),
            status: 'scheduled',
            amount: 250000,
            paid_amount,
            accounts_payable: { id: 60, balance: 400000, paid_amount: 100000 },
          })),
        ),
      },
      ap_payments: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      },
    };

    const out = await build(prisma).getDashboard();

    expect(out.total_scheduled).toEqual({ amount: 400000, count: 2 });
  });
});
