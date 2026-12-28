import {
  ORDER_ITEM_RESTOCK_COST_EVENT,
  REFUND_RESTOCK_COST_EVENT,
} from '../../orders/shared/refund-restock-cost.event';
import type { CostExit } from '../../orders/shared/cost-exit';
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

  type Entry = [source_type: string, source_id: number, amount: number];
  const SALE: Entry[] = [['order.completed', 8, 100000]];
  const DELIVERY = { id: 70, subtype: 'customer_delivery' };
  const RETURNED = { id: 90, subtype: 'customer_return' };

  /** Pedido 8: líneas 801 y 802, con las reposiciones 55 y 56 y los reembolsos 30 y 31. */
  function build(
    books: {
      entries?: Entry[]; tray?: Entry[]; plan?: boolean; note?: object; notes?: object[]; productions?: object[];
    } = {},
  ) {
    const service = Object.create(AutoEntryService.prototype);
    const lock = jest.fn().mockResolvedValue(1);
    const rows = (entries: Entry[]) =>
      jest.fn(async ({ where }: any) =>
        entries
          .filter(([type, id]) =>
            where.OR.some((s: any) => s.source_type === type && s.source_id.in.includes(id)),
          )
          .map(([source_type, source_id, amount]) => ({
            source_type, source_id, total_debit: String(amount),
            event_payload: {
              lines: [{ debit_amount: amount, credit_amount: 0 }, { debit_amount: 0, credit_amount: amount }],
            },
          })),
      );
    const db = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue(books.note ?? null),
        findMany: jest.fn().mockResolvedValue(books.notes ?? [DELIVERY]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      order_items: {
        // Ninguna es un plato de cocina.
        findMany: jest.fn().mockResolvedValue([
          { id: 801, product_id: 1, product_variant_id: null, inventory_consumed_at_fire: false },
          { id: 802, product_id: 2, product_variant_id: null, inventory_consumed_at_fire: false },
        ]),
      },
      production_orders: { findMany: jest.fn().mockResolvedValue(books.productions ?? []) },
      // Dos cancelaciones por unidades de la línea 801 (QUI-1440).
      order_events: {
        findMany: jest.fn().mockResolvedValue([{ id: 701 }, { id: 702 }]),
        findFirst: jest.fn().mockResolvedValue({ order_id: 8 }),
      },
      refunds: {
        findFirst: jest.fn().mockResolvedValue({ order_id: 8 }),
        findMany: jest.fn().mockResolvedValue([{ id: 30, refund_items: [] }, { id: 31, refund_items: [] }]),
      },
      order_return_decisions: { findMany: jest.fn().mockResolvedValue([{ id: 55 }, { id: 56 }]) },
      accounting_entries: {
        findMany: rows(books.entries ?? SALE), findFirst: jest.fn().mockResolvedValue(null),
      },
      accounting_entry_failures: { findMany: rows(books.tray ?? []) },
    };
    Object.assign(service, {
      prisma: {
        withoutScope: () => db,
        $transaction: (work: (tx: object) => unknown) => work({ $executeRaw: lock }),
      },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      order_return_slots: 4,
      order_return_queue: [],
      entry_failure_service: { recordSkip: jest.fn() },
      store_tz_cache: new Map([[2, 'America/Bogota']]),
      autoAccountingAllowed: jest.fn().mockResolvedValue(books.plan ?? true),
      resolveAccountLine: jest.fn(
        async (_org: number, key: string, _text: string, debit_amount: number, credit_amount: number) => ({ key, debit_amount, credit_amount }),
      ),
      createAutoEntry: jest.fn(async (entry: object) => entry),
      postAutoEntry: jest.fn(async (entry: object) => entry),
    });
    return { service, db, lock };
  }

  const amount = (value: number) => ({
    lines: [{ debit_amount: value, credit_amount: 0 }, { debit_amount: 0, credit_amount: value }],
  });
  /** El reembolso, con las salidas de lo que volvió. */
  const refundOf = (...cost_exits: CostExit[]) => ({
    ...EVENT, cost_exits, total_cost: cost_exits.reduce((sum, exit) => sum + exit.cost, 0),
  });
  const replacement = (cost = 3000, decision_id = 55): CostExit => ({ decision_id, cost });

  it('débito al inventario y crédito al costo, uno por reembolso', async () => {
    const { service } = build();
    expect(await service.onRefundRestocked(EVENT)).toMatchObject({
      source_type: 'refund.restocked',
      source_id: 31,
      store_id: 2,
      lines: [
        { key: 'dispatch_note.return.inventory', debit_amount: 3000, credit_amount: 0 },
        { key: 'dispatch_note.return.cogs', debit_amount: 0, credit_amount: 3000 },
      ],
    });
  });

  it('va el día de la devolución en hora de la tienda, aunque entre después', async () => {
    const NOV_30 = new Date('2026-11-30T00:00:00.000Z');
    const { service } = build();
    expect(await service.onRefundRestocked(EVENT)).toMatchObject({ entry_date: NOV_30 });
    // Lo que espera en la bandeja guarda esa misma fecha para el reintento.
    const waiting = build({ entries: [] }).service;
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
        { key: 'dispatch_note.return.inventory', debit_amount: 3000, credit_amount: 0 },
        { key: 'dispatch_note.return.cogs', debit_amount: 0, credit_amount: 3000 },
      ],
    });
    expect(ORDER_ITEM_RESTOCK_COST_EVENT).toBe('order_item.accounting.restocked');
  });

  it('cancelar unidades dos veces: un asiento por cancelación y entre todas no pasan de lo cargado', async () => {
    const { refund_id: _refund, ...cost } = refundOf({ order_item_id: 801, cost: 3000 });
    const units = (cancel_event_id: number) => ({ ...cost, order_item_id: 801, cancel_event_id });
    const first = build({ entries: [['order.completed', 8, 5000]] });
    expect(await first.service.onOrderItemRestocked(units(701))).toMatchObject({
      source_type: 'order_item.restocked_units', source_id: 701, ...amount(3000),
    });
    const second = build({ entries: [['order.completed', 8, 5000], ['order_item.restocked_units', 701, 3000]] });
    const entry = await second.service.onOrderItemRestocked(units(702));
    expect(entry).toMatchObject({ source_type: 'order_item.restocked_units', source_id: 702, ...amount(2000) });
    expect(await second.service.postRetriedEntry(entry)).toMatchObject(amount(2000));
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
    const { service } = build({ entries: [] });
    expect(await service.onRefundRestocked(EVENT)).toBeNull();
    expect(service.createAutoEntry).not.toHaveBeenCalled();
    expect(service.entry_failure_service.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({ cause: 'SKIPPED_SALE_COST_NOT_BOOKED', source_id: 31 }),
    );
  });

  /**
   * Como contador, quiero que cada unidad que vuelve regrese el costo de la salida que la
   * sacó, y solo si ese costo está en los libros, para que el inventario valga lo de la bodega.
   */
  describe('regresa el costo de la salida que sacó cada unidad', () => {
    it.each([['más barata', 400], ['más cara', 900]])(
      'una reposición %s que la venta: el de la reposición',
      async (_case, cost) => {
        const { service } = build({
          entries: [['order.completed', 8, 600], ['return_decision.delivered', 55, cost]],
        });
        expect(await service.onRefundRestocked(refundOf(replacement(cost)))).toMatchObject(amount(cost));
        // Si la reposición no se contabilizó, la venta no le presta su costo.
        const unbooked = build();
        expect(await unbooked.service.onRefundRestocked(refundOf(replacement(cost)))).toBeNull();
      },
    );

    it('una unidad de la venta y otra repuesta: cada una por lo suyo', async () => {
      const event = refundOf({ order_item_id: 801, cost: 600 }, replacement(900));
      const both = build({ entries: [['order.completed', 8, 600], ['return_decision.delivered', 55, 900]] });
      expect(await both.service.onRefundRestocked(event)).toMatchObject(amount(1500));
      const only_sale = build({ entries: [['order.completed', 8, 600]] });
      expect(await only_sale.service.onRefundRestocked(event)).toMatchObject(amount(600));
    });

    it.each([[70, 71], [71, 70]])(
      'dos remisiones y solo la %d en los libros: lo que sacó la %d no regresa costo',
      async (booked, unbooked) => {
        const { service } = build({
          notes: [DELIVERY, { ...DELIVERY, id: 71 }],
          entries: [['dispatch_note.delivered', booked, 5000]],
        });
        expect(await service.onRefundRestocked(refundOf({ dispatch_note_id: unbooked, cost: 3000 }))).toBeNull();
        expect(await service.onRefundRestocked(refundOf({ dispatch_note_id: booked, cost: 3000 })))
          .toMatchObject(amount(3000));
      },
    );

    it('lo fabricado para la venta: el de su orden de producción', async () => {
      const exit = { order_item_id: 801, by_production: true, cost: 3000 };
      const productions = [{ id: 100, product_id: 1, product_variant_id: null }];
      const booked = build({ productions, entries: [['production.sale_cogs', 100, 3000]] });
      expect(await booked.service.onRefundRestocked(refundOf(exit))).toMatchObject(amount(3000));
      const { service } = build({ productions });
      expect(await service.onRefundRestocked(refundOf(exit))).toBeNull();
    });

    it('el costo de la reposición también cuenta si espera en la bandeja', async () => {
      const { service } = build({ entries: [], tray: [['return_decision.delivered', 55, 3000]] });
      expect(await service.onRefundRestocked(refundOf(replacement()))).toMatchObject(amount(3000));
      expect(service.entry_failure_service.recordSkip).not.toHaveBeenCalled();
    });

    it('nunca devuelve más de lo que cargó la salida, ni usa la reposición de otra línea', async () => {
      const own = build({ entries: [['return_decision.delivered', 55, 3000]] });
      expect(await own.service.onRefundRestocked(refundOf(replacement(6000)))).toMatchObject(amount(3000));
      const other = build({ entries: [['return_decision.delivered', 56, 3000]] });
      expect(await other.service.onRefundRestocked(refundOf(replacement()))).toBeNull();
      expect(other.service.entry_failure_service.recordSkip).toHaveBeenCalled();
    });

    /**
     * Como contador, quiero que dos reembolsos de lo mismo no devuelvan dos veces el costo de
     * una reposición, para que el costo de ventas no quede por debajo de lo real.
     */
    describe('el tope descuenta lo que ya se devolvió', () => {
      const event = refundOf(replacement());

      it.each(['entries', 'tray'] as const)(
        'el segundo reembolso no devuelve otra vez el mismo costo (%s)',
        async (table) => {
          const rows: Entry[] = [['return_decision.delivered', 55, 3000], ['refund.restocked', 30, 3000]];
          const { service } = build(table === 'tray' ? { entries: [], tray: rows } : { entries: rows });
          expect(await service.onRefundRestocked(event)).toBeNull();
          expect(service.entry_failure_service.recordSkip).toHaveBeenCalled();
        },
      );

      it('si quedó una parte, devuelve solo esa', async () => {
        const { service } = build({
          entries: [['return_decision.delivered', 55, 5000], ['refund.restocked', 30, 3000]],
        });
        expect(await service.onRefundRestocked(event)).toMatchObject(amount(2000));
      });

      it.each([['return_decision.returned', 55], ['order_item.restocked', 801]] as const)(
        'también descuenta %s',
        async (type, id) => {
          const { service } = build({ entries: [['return_decision.delivered', 55, 3000], [type, id, 3000]] });
          expect(await service.onRefundRestocked(event)).toBeNull();
        },
      );

      it('lo que devolvió otra línea no le quita a esta', async () => {
        const { service } = build({
          entries: [
            ['return_decision.delivered', 55, 3000],
            ['return_decision.delivered', 56, 6000],
            ['refund.restocked', 30, 6000],
          ],
        });
        expect(await service.onRefundRestocked(event)).toMatchObject(amount(3000));
      });

      it('el que ya espera en la bandeja no se descuenta a sí mismo', async () => {
        const { service } = build({
          entries: [['return_decision.delivered', 55, 3000]], tray: [['refund.restocked', 31, 3000]],
        });
        expect(await service.onRefundRestocked(event)).toMatchObject(amount(3000));
      });

      it('al reintentar lo que esperaba completo, entra solo hasta el tope', async () => {
        const { service, lock } = build({
          entries: [['return_decision.delivered', 55, 5000], ['refund.restocked', 30, 3000]],
        });
        const waiting = {
          source_type: 'refund.restocked', source_id: 31, organization_id: 1,
          cost_exits: [replacement(6000)], ...amount(6000),
        };
        expect(await service.retryHoldReason(waiting)).toBeNull();
        expect(await service.postRetriedEntry(waiting)).toMatchObject(amount(2000));
        expect(lock).toHaveBeenCalledTimes(1);
      });
    });

    it('al reversar la entrega sigue la misma regla', async () => {
      const { refund_id: _refund, ...cost } = refundOf(replacement());
      const { service } = build({ entries: [['return_decision.delivered', 55, 3000]] });
      expect(await service.onOrderItemRestocked({ ...cost, order_item_id: 801 })).toMatchObject({
        source_type: 'order_item.restocked', source_id: 801, ...amount(3000),
      });
      expect(
        await service.onOrderItemRestocked({
          ...cost, order_item_id: 802, cost_exits: [{ order_item_id: 802, cost: 3000 }],
        }),
      ).toBeNull();
    });
  });

  /**
   * Como contador, quiero que recibir o anular una devolución por remisión solo mueva el costo
   * que de verdad se cargó, para que el costo de ventas no quede negativo.
   */
  describe('devolución de cliente por remisión', () => {
    const RETURN = {
      dispatch_note_id: 90, dispatch_number: 'REM-90', organization_id: 1, store_id: 2,
      direction: 'inbound', subtype: 'customer_return', total_cost: 3000, occurred_at: EVENT.restocked_at,
    };
    const ofOrder = { order_id: null, related_dispatch_id: 70, related_dispatch: { order_id: 8 } };
    const standalone = { order_id: null, related_dispatch_id: 70, related_dispatch: { order_id: null } };
    const notes = [DELIVERY, RETURNED];
    const delivered: Entry[] = [['dispatch_note.delivered', 70, 3000]];
    const cost_exits = [{ dispatch_note_id: 70, cost: 3000 }];

    it.each([['con pedido', ofOrder], ['sin pedido', standalone]])(
      '%s y costo cargado: el asiento de siempre',
      async (_case, note) => {
        const { service } = build({ note, notes, entries: delivered });
        expect(await service.onDispatchNoteReceived({ ...RETURN, cost_exits })).toMatchObject({
          source_type: 'dispatch_note.received', source_id: 90, ...amount(3000),
        });
        expect(service.entry_failure_service.recordSkip).not.toHaveBeenCalled();
      },
    );

    it.each([['con pedido', ofOrder], ['sin pedido', standalone]])(
      '%s y sin costo cargado: no lo resta, deja constancia y el reintento tampoco lo mete',
      async (_case, note) => {
        const { service } = build({ note, notes, entries: [] });
        expect(await service.onDispatchNoteReceived({ ...RETURN, cost_exits })).toBeNull();
        expect(service.createAutoEntry).not.toHaveBeenCalled();
        const [[skip]] = service.entry_failure_service.recordSkip.mock.calls;
        expect(skip).toMatchObject({ cause: 'SKIPPED_SALE_COST_NOT_BOOKED', source_id: 90 });
        expect(skip.event_payload).toMatchObject({ cost_exits });
        expect(await service.retryHoldReason(skip.event_payload)).toMatch(/^SKIPPED_SALE_COST_NOT_BOOKED/);
        expect(await service.postRetriedEntry(skip.event_payload)).toBeNull();
        expect(service.postAutoEntry).not.toHaveBeenCalled();
      },
    );

    it('lo que sacó otra remisión del pedido mira el asiento de esa, no el de la devuelta', async () => {
      const other = [{ dispatch_note_id: 71, cost: 3000 }];
      const all = [...notes, { ...DELIVERY, id: 71 }];
      const { service } = build({ note: ofOrder, notes: all, entries: delivered });
      expect(await service.onDispatchNoteReceived({ ...RETURN, cost_exits: other })).toBeNull();
      const booked = build({ note: ofOrder, notes: all, entries: [['dispatch_note.delivered', 71, 3000]] });
      expect(await booked.service.onDispatchNoteReceived({ ...RETURN, cost_exits: other })).toMatchObject(amount(3000));
    });

    it('con pedido entra bajo el candado del pedido, una sola vez', async () => {
      const { service, lock } = build({ note: ofOrder, notes });
      await service.onDispatchNoteReceived(RETURN);
      expect(lock.mock.calls.map(([, ...key]: unknown[]) => key)).toEqual([[471211, 8]]);
    });

    it('comparte el tope de la reposición con los reembolsos', async () => {
      const received = build({
        note: ofOrder, notes,
        entries: [['return_decision.delivered', 55, 5000], ['refund.restocked', 31, 3000]],
      });
      expect(
        await received.service.onDispatchNoteReceived({ ...RETURN, cost_exits: [replacement()] }),
      ).toMatchObject(amount(2000));

      const consumed: Entry[] = [['return_decision.delivered', 55, 3000], ['dispatch_note.received', 90, 3000]];
      const refund = refundOf(replacement());
      expect(await build({ notes, entries: consumed }).service.onRefundRestocked(refund)).toBeNull();
      // Anular la devolución libera ese costo.
      consumed.push(['dispatch_note.void', 90, 3000]);
      expect(await build({ notes, entries: consumed }).service.onRefundRestocked(refund)).toMatchObject(amount(3000));
    });

    /**
     * Como contador, quiero que anular una devolución deshaga lo que ella cargó al recibirse,
     * para que el costo de ventas no suba por algo que nunca bajó.
     */
    describe('anular una devolución', () => {
      it.each([['con pedido', ofOrder], ['sin remisión de origen', { ...standalone, related_dispatch_id: null }]])(
        '%s: sin asiento de recepción no hay nada que reversar, aunque la venta esté en los libros',
        async (_case, note) => {
          const { service } = build({ note: { ...note, subtype: 'customer_return' }, notes, entries: [...SALE, ...delivered] });
          expect(await service.onDispatchNoteVoided({ ...RETURN, received_cost: 3000 })).toBeNull();
          expect(service.createAutoEntry).not.toHaveBeenCalled();
          expect(service.entry_failure_service.recordSkip).toHaveBeenCalled();
        },
      );

      it.each(['entries', 'tray'] as const)('recibida completa (%s): sale el costo de hoy, como siempre', async (table) => {
        const received: Entry[] = [['dispatch_note.received', 90, 3000]];
        const { service } = build({
          note: ofOrder, notes, ...(table === 'tray' ? { tray: received } : { entries: received }),
        });
        expect(
          await service.onDispatchNoteVoided({ ...RETURN, total_cost: 3500, received_cost: 3000 }),
        ).toMatchObject({ source_type: 'dispatch_note.void', ...amount(3500) });
      });

      it('recibida en parte: deshace esa parte, y el reintento no la reparte otra vez', async () => {
        const { service } = build({ note: ofOrder, notes, entries: [['dispatch_note.received', 90, 2000]] });
        const entry = await service.onDispatchNoteVoided({ ...RETURN, received_cost: 4000 });
        expect(entry).toMatchObject(amount(1500));
        expect(await service.postRetriedEntry(entry)).toMatchObject(amount(1500));
        // Un aviso anterior a este dato: hasta lo que cargó la recepción.
        expect(await service.onDispatchNoteVoided(RETURN)).toMatchObject(amount(2000));
      });
    });

    /**
     * Como contador, quiero que anular una entrega solo reste el costo que ella cargó, para
     * que una venta hecha con la contabilidad apagada no deje costo negativo.
     */
    describe('anular una entrega', () => {
      const VOID = {
        ...RETURN, direction: 'outbound', subtype: 'customer_delivery',
        cost_exits: [{ dispatch_note_id: 90, cost: 3000 }],
      };
      const own = { subtype: 'customer_delivery', order_id: null };
      const withOrder = { ...own, order_id: 8 };
      const all = [DELIVERY, { ...DELIVERY, id: 90 }];

      it.each([['suelta', own], ['con pedido', withOrder]])('%s y con su costo cargado: lo reversa', async (_case, note) => {
        const { service } = build({ note, notes: all, entries: [['dispatch_note.delivered', 90, 3000]] });
        expect(await service.onDispatchNoteVoided(VOID)).toMatchObject({
          source_type: 'dispatch_note.void', source_id: 90, ...amount(3000),
        });
      });

      it.each([['suelta', own], ['con pedido', withOrder]])(
        '%s y sin su costo cargado: el de la otra remisión no le sirve, deja constancia y el reintento tampoco lo mete',
        async (_case, note) => {
          const { service } = build({ note, notes: all, entries: delivered });
          expect(await service.onDispatchNoteVoided(VOID)).toBeNull();
          expect(service.createAutoEntry).not.toHaveBeenCalled();
          const [[skip]] = service.entry_failure_service.recordSkip.mock.calls;
          expect(skip).toMatchObject({ cause: 'SKIPPED_SALE_COST_NOT_BOOKED', source_id: 90 });
          expect(await service.retryHoldReason(skip.event_payload)).toMatch(/^SKIPPED_SALE_COST_NOT_BOOKED/);
        },
      );

      it('anular una recepción de compra sigue igual', async () => {
        const { service, db } = build({ entries: [] });
        expect(
          await service.onDispatchNoteVoided({ ...RETURN, subtype: 'purchase_receipt' }),
        ).toMatchObject(amount(3000));
        expect(db.dispatch_notes.findFirst).not.toHaveBeenCalled();
      });
    });

    it('una recepción de compra no pasa por esta comprobación', async () => {
      const { service, db } = build({ entries: [] });
      expect(await service.onDispatchNoteReceived({ ...RETURN, subtype: 'purchase_receipt' })).toMatchObject(amount(3000));
      expect(db.dispatch_notes.findFirst).not.toHaveBeenCalled();
    });
  });

  it('si el costo de la venta espera en la bandeja, sí lo devuelve', async () => {
    const { service } = build({ entries: [], tray: SALE });
    expect(await service.onRefundRestocked(EVENT)).toMatchObject({ source_type: 'refund.restocked' });
  });

  it('un plan sin contabilidad automática no llena la bandeja', async () => {
    const { service } = build({ entries: [], plan: false });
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
