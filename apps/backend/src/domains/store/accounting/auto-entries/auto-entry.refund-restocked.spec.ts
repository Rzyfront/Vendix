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
      refund_items: { findMany: jest.fn().mockResolvedValue([{ refund_id: 31, order_item_id: 801 }]) },
      order_return_decisions: { findMany: jest.fn().mockResolvedValue(books.replacements ?? []) },
      accounting_entries: {
        findFirst: jest.fn().mockResolvedValue(books.entry === undefined ? { id: 1 } : books.entry),
        findMany: jest.fn().mockResolvedValue([]),
      },
      accounting_entry_failures: {
        findFirst: jest.fn().mockResolvedValue(books.pending ?? null),
        findMany: jest.fn().mockResolvedValue([]),
      },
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
    type Entry = [source_type: string, source_id: number, amount: number];
    type Table = 'accounting_entries' | 'accounting_entry_failures';

    /** La reposición 55 es de la línea 801; la 56, de la 802. */
    function onlyReplacement(
      entries: Entry[],
      opts: { table?: Table; refund_items?: Array<[refund_id: number, order_item_id: number]> } = {},
    ) {
      const built = build({
        entry: null,
        replacements: [{ id: 55, order_item_id: 801 }, { id: 56, order_item_id: 802 }],
      });
      const { db } = built;
      db.refund_items.findMany.mockResolvedValue(
        (opts.refund_items ?? [[31, 801]]).map(([refund_id, order_item_id]) => ({ refund_id, order_item_id })),
      );
      db[opts.table ?? 'accounting_entries'].findMany.mockImplementation(async ({ where }: any) =>
        entries
          .filter(([type, id]) =>
            where.OR.some(
              (s: any) =>
                (s.source_type.in ?? [s.source_type]).includes(type) && s.source_id.in.includes(id),
            ),
          )
          .map(([source_type, source_id, amount]) => ({
            source_type,
            source_id,
            total_debit: String(amount),
            event_payload: {
              lines: [{ debit_amount: amount, credit_amount: 0 }, { debit_amount: 0, credit_amount: amount }],
            },
          })),
      );
      return built;
    }
    const amount = (value: number) => ({
      lines: [{ debit: value, credit: 0 }, { debit: 0, credit: value }],
    });

    it.each(['accounting_entries', 'accounting_entry_failures'] as const)(
      'devuelve el costo de la reposición (%s)',
      async (table) => {
        const { service } = onlyReplacement([['return_decision.delivered', 55, 3000]], { table });
        expect(await service.onRefundRestocked(EVENT)).toMatchObject({
          source_type: 'refund.restocked', ...amount(3000),
        });
        expect(service.entry_failure_service.recordSkip).not.toHaveBeenCalled();
      },
    );

    it('nunca devuelve más de lo que cargó la reposición', async () => {
      const { service } = onlyReplacement([['return_decision.delivered', 55, 3000]]);
      expect(await service.onRefundRestocked({ ...EVENT, total_cost: 6000 })).toMatchObject(amount(3000));
    });

    it('no cuenta la reposición de una línea que no volvió', async () => {
      const { service } = onlyReplacement([['return_decision.delivered', 56, 3000]]);
      expect(await service.onRefundRestocked(EVENT)).toBeNull();
    });

    /**
     * Como contador, quiero que dos reembolsos de lo mismo no devuelvan dos veces el costo de
     * una reposición, para que el costo de ventas no quede por debajo de lo real.
     */
    describe('el tope descuenta lo que ya se devolvió', () => {
      const two: Array<[number, number]> = [[30, 801], [31, 801]];

      it.each(['accounting_entries', 'accounting_entry_failures'] as const)(
        'el segundo reembolso no devuelve otra vez el mismo costo (%s)',
        async (table) => {
          const { service } = onlyReplacement(
            [['return_decision.delivered', 55, 3000], ['refund.restocked', 30, 3000]],
            { table, refund_items: two },
          );
          expect(await service.onRefundRestocked(EVENT)).toBeNull();
          expect(service.entry_failure_service.recordSkip).toHaveBeenCalled();
        },
      );

      it('si quedó una parte, devuelve solo esa', async () => {
        const { service } = onlyReplacement(
          [['return_decision.delivered', 55, 5000], ['refund.restocked', 30, 3000]],
          { refund_items: two },
        );
        expect(await service.onRefundRestocked(EVENT)).toMatchObject(amount(2000));
      });

      it.each([['return_decision.returned', 55], ['order_item.restocked', 801]] as const)(
        'también descuenta %s',
        async (type, id) => {
          const { service } = onlyReplacement([['return_decision.delivered', 55, 3000], [type, id, 3000]]);
          expect(await service.onRefundRestocked(EVENT)).toBeNull();
        },
      );

      it('lo que devolvió otra línea no le quita a esta', async () => {
        const { service } = onlyReplacement(
          [
            ['return_decision.delivered', 55, 3000],
            ['return_decision.delivered', 56, 3000],
            ['refund.restocked', 30, 3000],
          ],
          { refund_items: [[30, 802], [31, 801]] },
        );
        expect(await service.onRefundRestocked(EVENT)).toMatchObject(amount(3000));
      });

      it('un reembolso anterior de varias líneas se reparte entre ellas', async () => {
        const { service } = onlyReplacement(
          [
            ['return_decision.delivered', 55, 3000],
            ['return_decision.delivered', 56, 6000],
            ['refund.restocked', 30, 6000],
          ],
          { refund_items: [[30, 801], [30, 802], [31, 801]] },
        );
        expect(await service.onRefundRestocked(EVENT)).toMatchObject(amount(1000));
      });

      it('el que ya espera en la bandeja no se descuenta a sí mismo', async () => {
        const { service } = onlyReplacement([
          ['return_decision.delivered', 55, 3000], ['refund.restocked', 31, 3000],
        ]);
        expect(await service.onRefundRestocked(EVENT)).toMatchObject(amount(3000));
      });

      it('al reintentar lo que esperaba completo, entra solo hasta el tope', async () => {
        const { service, db } = onlyReplacement(
          [['return_decision.delivered', 55, 5000], ['refund.restocked', 30, 3000]],
          { refund_items: two },
        );
        Object.assign(db, { refunds: { findFirst: jest.fn().mockResolvedValue({ order_id: 8 }) } });
        const waiting = {
          source_type: 'refund.restocked', source_id: 31, organization_id: 1,
          lines: [{ debit_amount: 6000, credit_amount: 0 }, { debit_amount: 0, credit_amount: 6000 }],
        };
        expect(await service.retryHoldReason(waiting)).toBeNull();
        expect((await service.withReturnableCost(waiting)).lines).toEqual([
          { debit_amount: 2000, credit_amount: 0 }, { debit_amount: 0, credit_amount: 2000 },
        ]);
      });
    });

    it('al reversar la entrega mira la reposición de esa línea', async () => {
      const { refund_id: _refund, ...cost } = EVENT;
      const { service } = onlyReplacement([['return_decision.delivered', 55, 3000]]);
      expect(await service.onOrderItemRestocked({ ...cost, order_item_id: 801 })).toMatchObject({
        source_type: 'order_item.restocked', source_id: 801,
      });
      expect(await service.onOrderItemRestocked({ ...cost, order_item_id: 802 })).toBeNull();
    });

    it('si la reposición tampoco se contabilizó, no hay costo que devolver', async () => {
      const { service } = onlyReplacement([]);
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
