import {
  ORDER_ITEM_RESTOCK_COST_EVENT,
  REFUND_RESTOCK_COST_EVENT,
} from '../../orders/shared/refund-restock-cost.event';
import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';

/** QUI-1419 — lo reabastecido sale del costo de ventas y vuelve al inventario. */
describe('asiento del costo de lo devuelto y reabastecido', () => {
  const EVENT = {
    refund_id: 31, order_id: 8, order_number: 'V-8', organization_id: 1, store_id: 2,
    total_cost: 3000, user_id: 9,
    // 30 de noviembre, 9 p. m. en Colombia.
    restocked_at: new Date('2026-12-01T02:00:00.000Z'),
  };

  function build(
    books: { entry?: object | null; pending?: object | null; plan?: boolean; replacements?: object[] } = {},
  ) {
    const service = Object.create(AutoEntryService.prototype);
    const db = {
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([{ id: 70 }]) },
      production_orders: { findMany: jest.fn().mockResolvedValue([]) },
      refund_items: { findMany: jest.fn().mockResolvedValue([{ order_item_id: 801 }]) },
      order_return_decisions: { findMany: jest.fn().mockResolvedValue(books.replacements ?? []) },
      accounting_entries: {
        findFirst: jest.fn().mockResolvedValue(books.entry === undefined ? { id: 1 } : books.entry),
      },
      accounting_entry_failures: { findFirst: jest.fn().mockResolvedValue(books.pending ?? null) },
    };
    Object.assign(service, {
      prisma: { withoutScope: () => db },
      entry_failure_service: { recordSkip: jest.fn() },
      store_tz_cache: new Map([[2, 'America/Bogota']]),
      autoAccountingAllowed: jest.fn().mockResolvedValue(books.plan ?? true),
      resolveAccountLine: jest.fn(
        async (_org: number, key: string, _text: string, debit: number, credit: number) => ({ key, debit, credit }),
      ),
      createAutoEntry: jest.fn(async (entry: object) => entry),
    });
    return { service, db };
  }

  it('débito al inventario y crédito al costo, uno por reembolso', async () => {
    const { service, db } = build();
    expect(await service.onRefundRestocked(EVENT)).toMatchObject({
      source_type: 'refund.restocked',
      source_id: 31,
      store_id: 2,
      lines: [
        { key: 'dispatch_note.return.inventory', debit: 3000, credit: 0 },
        { key: 'dispatch_note.return.cogs', debit: 0, credit: 3000 },
      ],
    });
    // El costo de la venta pudo entrar por la orden o por su remisión.
    expect(db.accounting_entries.findFirst.mock.calls[0][0].where.OR).toEqual(
      expect.arrayContaining([
        { source_type: 'order.completed', source_id: 8 },
        { source_type: 'dispatch_note.delivered', source_id: { in: [70] } },
      ]),
    );
  });

  it('va el día de la devolución en hora de la tienda, aunque entre después', async () => {
    const NOV_30 = new Date('2026-11-30T00:00:00.000Z');
    const { service } = build();
    expect(await service.onRefundRestocked(EVENT)).toMatchObject({ entry_date: NOV_30 });
    // Lo que espera en la bandeja guarda esa misma fecha para el reintento.
    const waiting = build({ entry: null }).service;
    await waiting.onRefundRestocked(EVENT);
    expect(waiting.entry_failure_service.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({ event_payload: expect.objectContaining({ entry_date: NOV_30 }) }),
    );
  });

  it('reversar una entrega con reingreso: mismo asiento, uno por línea', async () => {
    const { refund_id: _refund, ...cost } = EVENT;
    const { service } = build();
    expect(await service.onOrderItemRestocked({ ...cost, order_item_id: 801 })).toMatchObject({
      source_type: 'order_item.restocked',
      source_id: 801,
      entry_date: new Date('2026-11-30T00:00:00.000Z'),
      lines: [
        { key: 'dispatch_note.return.inventory', debit: 3000, credit: 0 },
        { key: 'dispatch_note.return.cogs', debit: 0, credit: 3000 },
      ],
    });
    expect(ORDER_ITEM_RESTOCK_COST_EVENT).toBe('order_item.accounting.restocked');
  });

  it('si el aviso se repite, la llave es la misma y el motor no lo contabiliza dos veces', async () => {
    const { service } = build();
    await service.onRefundRestocked(EVENT);
    await service.onRefundRestocked(EVENT);
    const keys = service.createAutoEntry.mock.calls.map(([e]: any) => [e.source_type, e.source_id]);
    expect(keys).toEqual([['refund.restocked', 31], ['refund.restocked', 31]]);
  });

  it('sin costo no hay asiento', async () => {
    const { service } = build();
    expect(await service.onRefundRestocked({ ...EVENT, total_cost: 0 })).toBeNull();
    expect(service.createAutoEntry).not.toHaveBeenCalled();
  });

  it('si el costo de la venta nunca se contabilizó, no lo resta y deja constancia', async () => {
    const { service } = build({ entry: null });
    expect(await service.onRefundRestocked(EVENT)).toBeNull();
    expect(service.createAutoEntry).not.toHaveBeenCalled();
    expect(service.entry_failure_service.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({ cause: 'SKIPPED_SALE_COST_NOT_BOOKED', source_id: 31 }),
    );
  });

  describe('la venta no tiene asiento de costo, pero su reposición sí', () => {
    /** En los libros, o en la bandeja, solo está la reposición 55. */
    const onlyReplacement = (table: 'accounting_entries' | 'accounting_entry_failures') => {
      const built = build({ entry: null, replacements: [{ id: 55, replacement_cost: '3000.0000' }] });
      built.db[table].findFirst.mockImplementation(async ({ where }: any) =>
        where.OR.some((s: any) => s.source_type === 'return_decision.delivered' && s.source_id === 55)
          ? { id: 9 }
          : null,
      );
      return built;
    };

    it.each(['accounting_entries', 'accounting_entry_failures'] as const)(
      'devuelve el costo de la reposición (%s)',
      async (table) => {
        const { service, db } = onlyReplacement(table);
        expect(await service.onRefundRestocked(EVENT)).toMatchObject({
          source_type: 'refund.restocked',
          lines: [{ debit: 3000, credit: 0 }, { debit: 0, credit: 3000 }],
        });
        expect(service.entry_failure_service.recordSkip).not.toHaveBeenCalled();
        // Solo cuentan las reposiciones de las líneas que volvieron a la bodega.
        expect(db.refund_items.findMany.mock.calls[0][0].where).toEqual({
          refund_id: 31, inventory_action: 'restock',
        });
        expect(db.order_return_decisions.findMany.mock.calls[0][0].where).toMatchObject({
          order_id: 8, order_item_id: { in: [801] }, replacement_status: 'delivered',
        });
      },
    );

    it('nunca devuelve más de lo que cargó la reposición', async () => {
      const { service } = onlyReplacement('accounting_entries');
      expect(await service.onRefundRestocked({ ...EVENT, total_cost: 6000 })).toMatchObject({
        lines: [{ debit: 3000, credit: 0 }, { debit: 0, credit: 3000 }],
      });
    });

    it('al reversar la entrega mira la reposición de esa línea', async () => {
      const { refund_id: _refund, ...cost } = EVENT;
      const { service, db } = onlyReplacement('accounting_entries');
      expect(await service.onOrderItemRestocked({ ...cost, order_item_id: 801 })).toMatchObject({
        source_type: 'order_item.restocked', source_id: 801,
      });
      expect(db.refund_items.findMany).not.toHaveBeenCalled();
    });

    it('si la reposición tampoco se contabilizó, no hay costo que devolver', async () => {
      const { service } = build({ entry: null, replacements: [{ id: 55, replacement_cost: 3000 }] });
      expect(await service.onRefundRestocked(EVENT)).toBeNull();
      expect(service.entry_failure_service.recordSkip).toHaveBeenCalled();
    });
  });

  it('si el costo de la venta espera en la bandeja, sí lo devuelve', async () => {
    const { service } = build({ entry: null, pending: { id: 4 } });
    expect(await service.onRefundRestocked(EVENT)).toMatchObject({ source_type: 'refund.restocked' });
  });

  it('un plan sin contabilidad automática no llena la bandeja', async () => {
    const { service } = build({ entry: null, plan: false });
    await service.onRefundRestocked(EVENT);
    expect(service.entry_failure_service.recordSkip).not.toHaveBeenCalled();
  });

  it('respeta la contabilidad de inventario apagada y no tumba la devolución si falla', async () => {
    const onRefundRestocked = jest.fn().mockRejectedValue(new Error('sin cuenta'));
    const listener = Object.create(AccountingEventsListener.prototype);
    Object.assign(listener, {
      logger: { error: jest.fn() },
      auto_entry_service: { onRefundRestocked },
      isFlowEnabled: jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
    });
    await listener.handleRefundRestocked(EVENT);
    expect(onRefundRestocked).not.toHaveBeenCalled();
    await expect(listener.handleRefundRestocked(EVENT)).resolves.toBeUndefined();
    expect(listener.logger.error).toHaveBeenCalled();
    expect(REFUND_RESTOCK_COST_EVENT).toBe('refund.accounting.restocked');
  });
});
