import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';

/** QUI-1402 — reponer cuesta lo mismo que la reposición por remisión y no toca la venta. */
describe('asiento de una devolución sin devolver dinero', () => {
  const EVENT = {
    decision_id: 5, movement: 'delivered' as const, total_cost: 40, user_id: 9,
    order_number: 'V-1', organization_id: 1, store_id: 2,
    // 30 de noviembre, 9 p. m. en Colombia.
    occurred_at: new Date('2026-12-01T02:00:00.000Z'),
  };

  type Entry = [source_type: string, source_id: number, amount: number];

  /** Pedido 8, línea 801, con las decisiones 4 y 5. */
  function build(
    opts: { entries?: Entry[]; tray?: Entry[]; dish?: boolean } = {},
  ) {
    const rows = (entries: Entry[]) =>
      jest.fn(async ({ where }: any) =>
        entries
          .filter(([type, id]) =>
            where.OR.some((s: any) => s.source_type === type && s.source_id.in.includes(id)),
          )
          .map(([source_type, source_id, amount]) => ({
            source_type, source_id, total_debit: String(amount),
            event_payload: { lines: [{ debit_amount: amount, credit_amount: 0 }] },
          })),
      );
    const db = {
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      production_orders: { findMany: jest.fn().mockResolvedValue([]) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      order_return_decisions: {
        findFirst: jest.fn().mockResolvedValue({ order_id: 8 }),
        findMany: jest.fn().mockResolvedValue([{ id: 4 }, { id: 5 }]),
      },
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          { id: 801, product_id: 1, product_variant_id: null, inventory_consumed_at_fire: opts.dish ?? false },
        ]),
      },
      kitchen_tickets: { findMany: jest.fn().mockResolvedValue([{ id: 60 }, { id: 61 }]) },
      order_fulfillment_schedules: { findMany: jest.fn().mockResolvedValue([{ id: 40 }]) },
      accounting_entries: { findMany: rows(opts.entries ?? [['order.completed', 8, 1000]]) },
      accounting_entry_failures: { findMany: rows(opts.tray ?? []) },
    };
    const service = Object.create(AutoEntryService.prototype);
    service.resolveAccountLine = jest.fn(
      async (_org: number, key: string, _text: string, debit_amount: number, credit_amount: number) => ({ key, debit_amount, credit_amount }),
    );
    Object.assign(service, {
      prisma: {
        withoutScope: () => db,
        $transaction: (work: (tx: object) => unknown) => work({ $executeRaw: jest.fn() }),
      },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      order_return_slots: 4,
      order_return_queue: [],
      entry_failure_service: { recordSkip: jest.fn() },
      autoAccountingAllowed: jest.fn().mockResolvedValue(true),
      postAutoEntry: jest.fn(async (entry: object) => entry),
    });
    service.store_tz_cache = new Map([[2, 'America/Bogota']]);
    service.createAutoEntry = jest.fn(async (entry: object) => entry);
    return service as AutoEntryService & {
      createAutoEntry: jest.Mock;
      postAutoEntry: jest.Mock;
    };
  }

  it('reponer: costo contra inventario', async () => {
    expect(await build().onReturnDecisionCost(EVENT)).toMatchObject({
      source_type: 'return_decision.delivered',
      source_id: 5,
      store_id: 2,
      entry_date: new Date('2026-11-30T00:00:00.000Z'),
      lines: [
        { key: 'dispatch_note.delivered.cogs', debit_amount: 40, credit_amount: 0 },
        { key: 'dispatch_note.delivered.inventory', debit_amount: 0, credit_amount: 40 },
      ],
    });
  });

  it('lo que volvió a la venta: inventario contra costo', async () => {
    expect(await build().onReturnDecisionCost({ ...EVENT, movement: 'returned' })).toMatchObject({
      source_type: 'return_decision.returned',
      lines: [
        { key: 'dispatch_note.return.inventory', debit_amount: 40, credit_amount: 0 },
        { key: 'dispatch_note.return.cogs', debit_amount: 0, credit_amount: 40 },
      ],
    });
  });

  /**
   * Como contador, quiero que lo que vuelve sin devolver el dinero solo reste un costo que se
   * cargó, para que el costo de ventas no quede negativo.
   */
  describe('lo que volvió, de una venta sin asiento de costo', () => {
    const returned = {
      ...EVENT, movement: 'returned' as const, cost_exits: [{ order_item_id: 801, cost: 40 }],
    };

    it('no resta nada, deja constancia y el reintento tampoco lo mete', async () => {
      const service = build({ entries: [] });
      expect(await service.onReturnDecisionCost(returned)).toBeNull();
      expect(service.createAutoEntry).not.toHaveBeenCalled();
      const [[skip]] = (service as any).entry_failure_service.recordSkip.mock.calls;
      expect(skip).toMatchObject({
        cause: 'SKIPPED_SALE_COST_NOT_BOOKED', source_type: 'return_decision.returned', source_id: 5,
      });
      expect(await service.retryHoldReason(skip.event_payload)).toMatch(/^SKIPPED_SALE_COST_NOT_BOOKED/);
      expect(await service.postRetriedEntry(skip.event_payload)).toBeNull();
      expect(service.postAutoEntry).not.toHaveBeenCalled();
    });

    it('reponerlo sí carga su costo, como siempre', async () => {
      const service = build({ entries: [] });
      expect(await service.onReturnDecisionCost(EVENT)).toMatchObject({ source_type: 'return_decision.delivered' });
    });

    it('regresa el costo de una reposición anterior, no el de la que sale en la misma decisión', async () => {
      const again = { ...returned, cost_exits: [{ decision_id: 4, cost: 40 }] };
      const before = build({ entries: [['return_decision.delivered', 4, 30]] });
      expect(await before.onReturnDecisionCost(again)).toMatchObject({
        lines: [{ debit_amount: 30, credit_amount: 0 }, { debit_amount: 0, credit_amount: 30 }],
      });
      const same = build({ entries: [['return_decision.delivered', 5, 40]] });
      expect(await same.onReturnDecisionCost(returned)).toBeNull();
      // Una fila anterior a este dato tampoco usa la que sale con ella.
      expect(await same.onReturnDecisionCost({ ...EVENT, movement: 'returned' })).toBeNull();
    });
  });

  /**
   * Como dueño de un restaurante, quiero que un plato devuelto sin devolver el dinero regrese
   * su costo, para que el costo de ventas sea el de lo que de verdad se vendió.
   */
  describe('lo que volvió es un plato: su costo entró por la cocina, no con la venta', () => {
    const returned = {
      ...EVENT, movement: 'returned' as const, cost_exits: [{ order_item_id: 801, cost: 40 }],
    };
    const whole = { lines: [{ debit_amount: 40, credit_amount: 0 }, { debit_amount: 0, credit_amount: 40 }] };

    it.each([
      ['enviado a cocina', 'kitchen.fired', 60, false],
      ['pedido programado', 'scheduled_order.produced', 40, false],
      ['su asiento espera en la bandeja', 'kitchen.fired', 61, true],
    ] as const)('%s: regresa completo, también al reintentar', async (_case, type, id, pending) => {
      const cost: Entry[] = [[type, id, 100]];
      const service = build({ dish: true, entries: pending ? [] : cost, tray: pending ? cost : [] });
      const entry = await service.onReturnDecisionCost(returned);
      expect(entry).toMatchObject({ source_type: 'return_decision.returned', ...whole });
      expect((service as any).entry_failure_service.recordSkip).not.toHaveBeenCalled();
      expect(await service.retryHoldReason(entry as any)).toBeNull();
      expect(await service.postRetriedEntry(entry as any)).toMatchObject(whole);
    });

    it('si la cocina no cargó su costo, no resta nada', async () => {
      expect(await build({ dish: true, entries: [] }).onReturnDecisionCost(returned)).toBeNull();
      // El costo de los demás productos del pedido tampoco le sirve.
      expect(await build({ dish: true }).onReturnDecisionCost(returned)).toBeNull();
    });

    it('el costo de un plato no sirve para otro producto del mismo pedido', async () => {
      const service = build({ dish: false, entries: [['kitchen.fired', 60, 100]] });
      expect(await service.onReturnDecisionCost(returned)).toBeNull();
    });
  });

  it('un plato entregado que vuelve en un reembolso regresa solo el costo que su salida cargó', async () => {
    const dish = {
      order_id: 8, order_item_id: 801, organization_id: 1, store_id: 2,
      disposition: 'reuse' as const, total_cost: 40,
    };
    const cost_exits = [{ decision_id: 4, cost: 40 }];
    const booked = build({ dish: true, entries: [['return_decision.delivered', 4, 40]] });
    expect(await booked.onPreparedDishDisposition({ ...dish, cost_exits })).toMatchObject({
      source_type: 'order_item.prepared_disposition', lines: [{ debit_amount: 40 }, { credit_amount: 40 }],
    });
    const kitchen_only = build({ dish: true, entries: [['kitchen.fired', 60, 100]] });
    expect(await kitchen_only.onPreparedDishDisposition({ ...dish, cost_exits })).toBeNull();
    // Cancelado en cocina, sin salidas: como siempre.
    expect(await build({ dish: true, entries: [] }).onPreparedDishDisposition(dish)).not.toBeNull();
  });

  it('sin costo no hay asiento', async () => {
    const service = build();
    expect(await service.onReturnDecisionCost({ ...EVENT, total_cost: 0 })).toBeNull();
    expect(service.createAutoEntry).not.toHaveBeenCalled();
  });

  it('respeta la contabilidad de inventario apagada y no tumba la devolución si falla', async () => {
    const onReturnDecisionCost = jest.fn().mockRejectedValue(new Error('sin cuenta'));
    const listener = Object.create(AccountingEventsListener.prototype);
    Object.assign(listener, {
      logger: { error: jest.fn() },
      auto_entry_service: { onReturnDecisionCost },
      isFlowEnabled: jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
    });
    await listener.handleReturnDecisionCost(EVENT);
    expect(onReturnDecisionCost).not.toHaveBeenCalled();
    await expect(listener.handleReturnDecisionCost(EVENT)).resolves.toBeUndefined();
    expect(listener.logger.error).toHaveBeenCalled();
  });
});
