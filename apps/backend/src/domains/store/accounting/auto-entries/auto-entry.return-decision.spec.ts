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

  function build() {
    const service = Object.create(AutoEntryService.prototype);
    service.resolveAccountLine = jest.fn(
      async (_org: number, key: string, _text: string, debit: number, credit: number) => ({ key, debit, credit }),
    );
    service.store_tz_cache = new Map([[2, 'America/Bogota']]);
    service.createAutoEntry = jest.fn(async (entry: object) => entry);
    return service as AutoEntryService & { createAutoEntry: jest.Mock };
  }

  it('reponer: costo contra inventario', async () => {
    expect(await build().onReturnDecisionCost(EVENT)).toMatchObject({
      source_type: 'return_decision.delivered',
      source_id: 5,
      store_id: 2,
      entry_date: new Date('2026-11-30T00:00:00.000Z'),
      lines: [
        { key: 'dispatch_note.delivered.cogs', debit: 40, credit: 0 },
        { key: 'dispatch_note.delivered.inventory', debit: 0, credit: 40 },
      ],
    });
  });

  it('lo que volvió a la venta: inventario contra costo', async () => {
    expect(await build().onReturnDecisionCost({ ...EVENT, movement: 'returned' })).toMatchObject({
      source_type: 'return_decision.returned',
      lines: [
        { key: 'dispatch_note.return.inventory', debit: 40, credit: 0 },
        { key: 'dispatch_note.return.cogs', debit: 0, credit: 40 },
      ],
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
