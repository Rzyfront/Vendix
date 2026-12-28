import { AccountingEventsListener } from './accounting-events.listener';
import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import { AutoEntryService } from './auto-entry.service';

/** QUI-1402 — reponer cuesta lo mismo que la reposición por remisión y no toca la venta. */
describe('asiento de una devolución sin devolver dinero', () => {
  const EVENT = {
    decision_id: 5, movement: 'delivered' as const, total_cost: 40, user_id: 9,
    order_number: 'V-1', organization_id: 1, store_id: 2,
    // 30 de noviembre, 9 p. m. en Colombia.
    occurred_at: new Date('2026-12-01T02:00:00.000Z'),
  };

  type Entry = [source_type: string, source_id: number, amount: number, description?: string];

  /** Pedido 8, línea 801, con las decisiones 4 y 5. */
  function build(
    opts: { entries?: Entry[]; tray?: Entry[]; dish?: boolean; lines?: object[]; cancelled_units?: object[]; book?: number } = {},
  ) {
    const rows = (entries: Entry[]) =>
      jest.fn(async ({ where }: any) =>
        entries
          .filter(([type, id]) =>
            where.OR.some((s: any) => s.source_type === type && s.source_id.in.includes(id)),
          )
          .map(([source_type, source_id, amount, description = '']) => ({
            source_type, source_id, total_debit: String(amount), description,
            accounting_entity_id: opts.book, accounting_entity: { store_id: null },
            event_payload: { description, lines: [{ debit_amount: amount, credit_amount: 0 }] },
          })),
      );
    const first = (entries: Entry[] = []) =>
      jest.fn(async ({ where }: any) =>
        entries.some(([type, id]) => type === where.source_type && id === where.source_id)
          ? { id: 1 }
          : null,
      );
    const db = {
      // Con `book`, la empresa cambió de modo fiscal y esos asientos quedaron en ese libro.
      fiscal_scope_audit_log: { findFirst: jest.fn().mockResolvedValue(opts.book ? { id: 1 } : null) },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      production_orders: { findMany: jest.fn().mockResolvedValue([]) },
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      // Dos reembolsos de una unidad; sus renglones son 71 y 72.
      refunds: {
        findMany: jest.fn().mockResolvedValue([
          { id: 31, refund_items: [{ id: 71 }] }, { id: 32, refund_items: [{ id: 72 }] },
        ]),
      },
      refund_items: { findFirst: jest.fn().mockResolvedValue({ refunds: { order_id: 8 } }) },
      audit_logs: {
        findMany: jest.fn().mockResolvedValue(opts.cancelled_units ?? []),
        findFirst: jest.fn().mockResolvedValue({ resource_id: 8 }),
      },
      order_return_decisions: {
        findFirst: jest.fn().mockResolvedValue({ order_id: 8 }),
        findMany: jest.fn().mockResolvedValue([{ id: 4 }, { id: 5 }]),
      },
      order_items: {
        findMany: jest.fn().mockResolvedValue(opts.lines ?? [
          { id: 801, product_id: 1, product_variant_id: null, inventory_consumed_at_fire: opts.dish ?? false },
        ]),
      },
      kitchen_tickets: { findMany: jest.fn().mockResolvedValue([{ id: 60 }, { id: 61 }]) },
      order_fulfillment_schedules: { findMany: jest.fn().mockResolvedValue([{ id: 40 }]) },
      accounting_entries: {
        findMany: rows(opts.entries ?? [['order.completed', 8, 1000]]), findFirst: first(opts.entries),
      },
      accounting_entry_failures: { findMany: rows(opts.tray ?? []), findFirst: first(opts.tray) },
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

    it('el aviso puede dejar asiento solo si el costo de la venta entró o está pendiente', async () => {
      const canPost = async (opts: Parameters<typeof build>[0]) => {
        const service = build({ entries: [] });
        await service.onReturnDecisionCost(returned);
        const [[skip]] = (service as any).entry_failure_service.recordSkip.mock.calls;
        return build(opts).noticeCanPost({ ...skip, error_message: `${skip.cause}: ${skip.detail}` });
      };
      expect(await canPost({ entries: [] })).toBe(false);
      expect(await canPost({ entries: [['order.completed', 8, 1000]] })).toBe(true);
      expect(await canPost({ entries: [], tray: [['order.completed', 8, 1000]] })).toBe(true);
      expect(await canPost({ entries: [], tray: [['order.completed', 9, 1000]] })).toBe(false);
    });

    it('anular una devolución sin costo tampoco deja asiento, salvo que su recepción esté pendiente', async () => {
      const canPost = (error_message: string) => {
        const service = build({ entries: [] });
        const db = (service as any).prisma.withoutScope();
        db.dispatch_notes.findFirst = jest.fn().mockResolvedValue({
          subtype: 'customer_return', order_id: 8, related_dispatch_id: null, related_dispatch: null,
        });
        const reception = {
          id: 1, organization_id: 1, source_type: 'dispatch_note.received', source_id: 90,
          resolved_at: null, error_message,
        };
        // Los asientos que esperan (con su monto) se leen aparte de los omitidos.
        db.accounting_entry_failures.findMany = jest.fn(async ({ where }: any) =>
          Array.isArray(where.NOT) || !matchesWhere(reception, where) ? [] : [reception],
        );
        return service.noticeCanPost({
          organization_id: 1,
          source_type: 'dispatch_note.void',
          error_message: 'SKIPPED_SALE_COST_NOT_BOOKED: sin costo',
          event_payload: {
            organization_id: 1, store_id: 2, source_type: 'dispatch_note.void', source_id: 90,
            description: '', lines: [{ account_code: '1', debit_amount: 40, credit_amount: 0 }],
          },
        });
      };
      expect(await canPost('SKIPPED_SALE_COST_NOT_BOOKED: sin costo')).toBe(false);
      expect(await canPost('SKIPPED_MISSING_MAPPING: falta la cuenta')).toBe(true);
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

  /**
   * Como dueño de un restaurante, quiero que cada plato devuelto en dinero mueva su costo una
   * sola vez y en su mes, para que inventario y Contabilidad digan lo mismo.
   */
  describe('platos devueltos en dinero: cada reembolso, su asiento', () => {
    const refund = {
      order_id: 8, order_item_id: 801, refund_item_id: 72, organization_id: 1, store_id: 2,
      disposition: 'reuse' as const, total_cost: 5000,
      cost_exits: [{ order_item_id: 801, cost: 5000 }],
      disposed_at: EVENT.occurred_at,
    };
    const { cost_exits: _exits, ...waste } = { ...refund, disposition: 'waste' as const };
    const KEY = 'order_item.refund_dish_disposition';
    const LINE = 'order_item.prepared_disposition';
    const amount = (value: number) => ({ lines: [{ debit_amount: value }, { credit_amount: value }] });
    const NOV_30 = new Date('2026-11-30T00:00:00.000Z');

    it('la llave es el renglón del reembolso; lo desechado va a pérdida', async () => {
      const service = build({ dish: true, entries: [['kitchen.fired', 60, 10000]] });
      expect(await service.onPreparedDishDisposition(refund)).toMatchObject({
        source_type: KEY, source_id: 72, entry_date: NOV_30,
        lines: [
          { key: 'order_item.prepared_reuse.inventory', debit_amount: 5000 },
          { key: 'order_item.prepared_disposition.cogs', credit_amount: 5000 },
        ],
      });
      expect(await service.onPreparedDishDisposition(waste)).toMatchObject({
        source_type: KEY, source_id: 72, entry_date: NOV_30,
        lines: [
          { key: 'order_item.prepared_waste.shrinkage', debit_amount: 5000 },
          { key: 'order_item.prepared_disposition.cogs', credit_amount: 5000 },
        ],
      });
    });

    it('tras cambiar de modo fiscal, vuelva o se deseche, va al libro donde lo cargó la cocina', async () => {
      const service = build({ dish: true, book: 90, entries: [['kitchen.fired', 60, 10000]] });
      for (const event of [refund, waste]) {
        expect(await service.onPreparedDishDisposition(event)).toMatchObject({
          accounting_entity_id: 90, entry_date: NOV_30,
        });
      }
    });

    it.each(['entries', 'tray'] as const)('con la línea ya asentada completa (%s) no agrega nada', async (table) => {
      const booked: Entry[] = [['kitchen.fired', 60, 10000], [LINE, 801, 10000]];
      const service = build({
        dish: true, entries: table === 'entries' ? booked : [], tray: table === 'tray' ? booked : [],
      });
      expect(await service.onPreparedDishDisposition(refund)).toBeNull();
      expect(await service.onPreparedDishDisposition(waste)).toBeNull();
      expect(service.createAutoEntry).not.toHaveBeenCalled();
    });

    it.each(['entries', 'tray'] as const)('el tope descuenta lo que regresó el otro reembolso (%s), no lo que se desechó', async (table) => {
      const books = (description: string) => {
        const other: Entry[] = [[KEY, 71, 5000, description]];
        const kitchen: Entry[] = [['kitchen.fired', 60, 5000]];
        return build({
          dish: true,
          entries: table === 'entries' ? [...kitchen, ...other] : kitchen,
          tray: table === 'tray' ? other : [],
        });
      };
      const service = books('Reuso plato devuelto — orden #8, ítem #801');
      expect(await service.onPreparedDishDisposition(refund)).toBeNull();
      expect((service as any).entry_failure_service.recordSkip).toHaveBeenCalledTimes(1);
      expect(
        await books('Merma plato devuelto — orden #8, ítem #801').onPreparedDishDisposition(refund),
      ).toMatchObject(amount(5000));
    });

    const dish = (id: number, cancelled_at: Date | null = null) => ({
      id, product_id: 1, product_variant_id: null, inventory_consumed_at_fire: true, cancelled_at,
    });
    it('uno enviado sin contabilidad y otro con ella: regresa una vez lo que se cargó', async () => {
      // El plato 802 ya regresó lo que cargó la cocina, con el asiento por línea de antes.
      const service = build({
        lines: [dish(801), dish(802)],
        entries: [['kitchen.fired', 60, 5000], [LINE, 802, 5000, 'Reuso plato preparado — orden #8, ítem #802']],
      });
      expect(await service.onPreparedDishDisposition(refund)).toBeNull();
    });

    it('lo cancelado en cocina descuenta del tope de los platos, no del de otro producto', async () => {
      const cancelled: Entry[] = [
        [LINE, 802, 3000, 'Reuso plato preparado — orden #8, ítem #802'],
        ['order_item.prepared_disposition_partial', 990, 1000, 'Reuso plato preparado — orden #8, ítem #801'],
      ];
      const lines = [dish(801), dish(802, new Date()), { ...dish(803), product_id: 3, inventory_consumed_at_fire: false }];
      const books = (kitchen: Entry[]) =>
        build({
          lines, cancelled_units: [{ id: 990 }],
          entries: [...kitchen, ...cancelled, ['order.completed', 8, 5000]],
        });
      const retail = { ...EVENT, movement: 'returned' as const, total_cost: 5000, cost_exits: [{ order_item_id: 803, cost: 5000 }] };
      // La cocina no cargó nada: el producto vuelve completo.
      expect(await books([]).onReturnDecisionCost(retail)).toMatchObject(amount(5000));
      // Cargó 4.000 y ya regresaron: del plato no queda nada; del producto, todo.
      expect(await books([['kitchen.fired', 60, 4000]]).onReturnDecisionCost(retail)).toMatchObject(amount(5000));
    });

    it('unidades canceladas de un plato entregado: hasta lo que cargó la cocina, también al reintentar', async () => {
      const PARTIAL = 'order_item.prepared_disposition_partial';
      const { refund_item_id: _refund, ...cancelled } = { ...refund, partial_disposition_id: 991 };
      const books = (before: Entry[]) =>
        build({
          dish: true, cancelled_units: [{ id: 990 }, { id: 991 }],
          entries: [['kitchen.fired', 60, 5000], ...before],
        });
      const first = books([]);
      const entry: any = await first.onPreparedDishDisposition(cancelled);
      expect(entry).toMatchObject({ source_type: PARTIAL, source_id: 991, ...amount(5000) });
      expect(await first.retryHoldReason(entry)).toBeNull();
      // Otra cancelación de la misma línea ya regresó una parte.
      const second = books([[PARTIAL, 990, 3000, 'Reuso plato preparado — orden #8, ítem #801']]);
      expect(await second.onPreparedDishDisposition(cancelled)).toMatchObject(amount(2000));
      expect(await second.postRetriedEntry(entry)).toMatchObject(amount(2000));
    });

    it('si espera en la bandeja y se reintenta otro mes, conserva su día y su tope', async () => {
      jest.useFakeTimers().setSystemTime(EVENT.occurred_at);
      try {
        for (const event of [refund, waste, { ...refund, disposed_at: undefined }]) {
          const service = build({ dish: true, entries: [['kitchen.fired', 60, 5000]] });
          const waiting: any = await service.onPreparedDishDisposition(event);
          jest.setSystemTime(new Date('2027-01-05T15:00:00.000Z'));
          expect(await service.retryHoldReason(waiting)).toBeNull();
          expect(await service.postRetriedEntry(waiting)).toMatchObject({
            source_type: KEY, source_id: 72, entry_date: NOV_30, ...amount(5000),
          });
          jest.setSystemTime(EVENT.occurred_at);
        }
      } finally {
        jest.useRealTimers();
      }
      // El reintento vuelve a mirar el tope: el otro reembolso ya se llevó el costo.
      const spent = build({
        dish: true,
        entries: [['kitchen.fired', 60, 5000], [KEY, 71, 5000, 'Reuso plato devuelto — orden #8, ítem #801']],
      });
      const event: any = { ...refund, source_type: KEY, source_id: 72, lines: [{ debit_amount: 5000, credit_amount: 0 }] };
      expect(await spent.retryHoldReason(event)).toMatch(/^SKIPPED_SALE_COST_NOT_BOOKED/);
      expect(await spent.postRetriedEntry(event)).toBeNull();
    });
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
