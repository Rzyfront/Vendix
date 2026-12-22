import { Prisma } from '@prisma/client';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1311 — una orden vaciada se puede reabrir y vender otra vez. Cada venta
 * lleva su propio asiento de costo; repetir el evento de una venta no lo duplica.
 *
 * Reapertura, historial y contabilidad son los servicios reales sobre las mismas
 * tablas en memoria; solo se simulan las cuentas y el documento origen.
 */
describe('AutoEntryService · costo de una orden que se volvió a abrir (QUI-1311)', () => {
  const ORDER_ID = 1311;

  const build = () => {
    const entries: any[] = [];
    const lines: any[] = [];
    const events: any[] = [];
    const db: any = {
      order_events: {
        // Los ids del historial no tienen relación con los de la orden.
        create: jest.fn(async ({ data }: any) => {
          const row = { id: 9000 + events.length, ...data };
          events.push(row);
          return row;
        }),
        findFirst: jest.fn(async ({ where }: any) => {
          const [key] = where.payload.path;
          return (
            [...events]
              .reverse()
              .find(
                (e) =>
                  e.order_id === where.order_id &&
                  e.event_type === where.event_type &&
                  e.payload?.[key] === where.payload.equals,
              ) ?? null
          );
        }),
      },
      accounting_entries: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.entry_number
            ? (entries.at(-1) ?? null)
            : (entries.find(
                (e) => e.source_type === where.source_type && e.source_id === where.source_id,
              ) ?? null),
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: entries.length + 1, ...data };
          entries.push(row);
          return row;
        }),
      },
      accounting_entry_lines: {
        createMany: jest.fn(async ({ data }: any) => {
          lines.push(...data);
          return { count: data.length };
        }),
      },
      fiscal_periods: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.status === 'open' ? { id: 3, name: '2026-12', status: 'open' } : null,
        ),
      },
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      chart_of_accounts: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, code: '613505', accounting_entity_id: 25 },
          { id: 2, code: '143505', accounting_entity_id: 25 },
        ]),
      },
      users: { findUnique: jest.fn().mockResolvedValue(null) },
      order_items: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      payments: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      refunds: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      withholding_calculations: { findMany: jest.fn().mockResolvedValue([]) },
      orders: {
        findUnique: jest.fn().mockResolvedValue({ internal_notes: null }),
        update: jest.fn().mockResolvedValue({}),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    db.$transaction = jest.fn((cb: any) => cb(db));
    db.withoutScope = () => db;

    const accounting = new AutoEntryService(
      db,
      {} as any,
      {
        resolveAccountingEntityForFiscal: jest
          .fn()
          .mockResolvedValue({ id: 25, scope: 'STORE', store_id: 4 }),
      } as any,
      { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    jest
      .spyOn(accounting as any, 'resolveEntryDate')
      .mockResolvedValue(new Date('2026-12-22T05:00:00.000Z'));
    jest.spyOn(accounting as any, 'resolveAccountLine').mockImplementation((async (
      _org: number,
      key: string,
      description: string,
      debit_amount: number,
      credit_amount: number,
    ) => ({
      account_code: key.endsWith('cogs') ? '613505' : '143505',
      description,
      debit_amount,
      credit_amount,
    })) as any);

    const flow = new OrderFlowService(
      db, { emit: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, { logCustom: jest.fn() } as any, undefined as any,
    );
    (flow as any).orderHistoryService = new OrderHistoryService(db);
    jest.spyOn(flow as any, 'recalcOrderTotalsFromActiveLinesInTx').mockResolvedValue(undefined);

    /** La orden entregada, pagada y reembolsada por completo se reabre. */
    const reopen = async (state = 'refunded') => {
      jest.spyOn(flow, 'getOrder').mockResolvedValue({
        id: ORDER_ID,
        store_id: 4,
        state,
        stores: { organization_id: 1 },
        dispatch_fulfillment: 'none',
        order_items: [{ id: 1, quantity: 1, refunded_qty: 1, cancelled_at: null }],
        payments: [{ id: 10, state: 'refunded', amount: new Prisma.Decimal(100) }],
      } as any);
      await flow.reopenEmptiedOrderInTx(db, ORDER_ID, 'Agregar productos');
    };
    const deliver = (total_cost: number) =>
      accounting.onOrderCompleted({
        order_id: ORDER_ID, organization_id: 1, store_id: 4, total_cost,
      });
    return { entries, lines, events, reopen, deliver };
  };

  const totals = (entries: any[]) => entries.map((e) => Number(e.total_debit));

  it('entregar → reembolsar → reabrir → entregar: dos asientos de costo', async () => {
    const { entries, lines, events, reopen, deliver } = build();
    await deliver(60);
    await reopen();
    await deliver(30);

    expect(totals(entries)).toEqual([60, 30]);
    expect(entries[0]).toMatchObject({ source_type: 'order.completed', source_id: ORDER_ID });
    expect(entries[1]).toMatchObject({
      source_type: 'order.reopened_sale',
      source_id: events.find((e) => e.event_type === 'state_changed').id,
      entry_type: 'auto_inventory',
    });
    expect(lines.map((l) => [l.account_id, Number(l.debit_amount), Number(l.credit_amount)])).toEqual([
      [1, 60, 0], [2, 0, 60], [1, 30, 0], [2, 0, 30],
    ]);
  });

  it('repetir el evento dentro de la misma venta no duplica el asiento', async () => {
    const { entries, reopen, deliver } = build();
    await deliver(60);
    await deliver(60);
    await reopen();
    await deliver(30);
    await deliver(30);
    expect(totals(entries)).toEqual([60, 30]);
  });

  it('cada reapertura es otra venta', async () => {
    const { entries, reopen, deliver } = build();
    await deliver(60);
    await reopen();
    await deliver(30);
    await reopen('delivered');
    await deliver(15);
    expect(totals(entries)).toEqual([60, 30, 15]);
  });

  it('una orden que nunca se reabrió conserva su llave de siempre', async () => {
    const { entries, events, deliver } = build();
    await deliver(60);
    expect(events).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ source_type: 'order.completed', source_id: ORDER_ID });
  });
});
