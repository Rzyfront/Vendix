import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1492 — Como dueño, quiero que el premio en saldo a favor quede como gasto de
 * publicidad contra lo que le debo al cliente, sin mover Caja; y que al retirarlo se
 * deshaga con las mismas cuentas.
 */
describe('premio en saldo a favor · su asiento', () => {
  const EVENT = {
    reward_id: 7,
    organization_id: 1,
    store_id: 10,
    amount: 10_000,
    occurred_at: new Date('2027-07-06T03:00:00Z'),
  };
  type Line = { account: { code: string }; debit_amount: number; credit_amount: number };

  const build = (posted: { entity?: number; lines?: Line[]; pending?: boolean } = {}, enabled = true) => {
    const configured = async (_org: number, key: string) => ({
      account_code: { 'loyalty.credit_granted.expense': '523560', 'wallet.topup.customer_advance': '280505' }[key],
      origin: 'system',
    });
    const db = {
      stores: { findUnique: async () => ({ timezone: 'America/Bogota' }), findFirst: async () => ({ timezone: 'America/Bogota' }) },
      accounting_entries: {
        findFirst: async () => (posted.entity == null ? null : { accounting_entity_id: posted.entity }),
        findMany: async () => [],
      },
      accounting_entry_lines: {
        findMany: async ({ where }: { where: object }) =>
          (posted.lines ?? []).filter((line) => ('debit_amount' in where ? line.debit_amount : line.credit_amount) > 0),
      },
      accounting_entry_failures: {
        findMany: async () =>
          posted.pending ? [{ source_type: 'loyalty.credit_granted', source_id: 7, event_payload: { lines: [] } }] : [],
      },
    };
    const recordFailure = jest.fn();
    const service = new AutoEntryService(
      { withoutScope: () => db } as never,
      { resolveForPosting: configured, configuredMapping: configured } as never,
      {} as never,
      {} as never,
      { recordFailure, retryWaiting: jest.fn() } as never,
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as never);
    const listener = Object.assign(Object.create(AccountingEventsListener.prototype), {
      auto_entry_service: service,
      logger: { log: jest.fn(), error: jest.fn() },
      isFlowEnabled: jest.fn().mockResolvedValue(enabled),
    }) as AccountingEventsListener;
    return { listener, create, recordFailure };
  };
  const linesOf = (create: jest.SpyInstance) =>
    create.mock.calls[0][0].lines.map((line: { account_code: string; debit_amount: number; credit_amount: number }) => [
      line.account_code, line.debit_amount, line.credit_amount,
    ]);

  it('débito 523560, crédito 280505, con la fecha del premio en la hora de la tienda', async () => {
    const { listener, create } = build();
    await listener.handleLoyaltyCreditGranted(EVENT);
    expect(create.mock.calls[0][0]).toMatchObject({ source_type: 'loyalty.credit_granted', source_id: 7, store_id: 10 });
    expect(create.mock.calls[0][0].entry_date!.toISOString().slice(0, 10)).toBe('2027-07-05');
    expect(linesOf(create)).toEqual([['523560', 10_000, 0], ['280505', 0, 10_000]]);
  });

  it('el retiro usa el libro y las cuentas del premio, aunque la tienda haya cambiado el mapeo', async () => {
    const { listener, create } = build({
      entity: 25,
      lines: [
        { account: { code: '529515' }, debit_amount: 10_000, credit_amount: 0 },
        { account: { code: '280505' }, debit_amount: 0, credit_amount: 10_000 },
      ],
    });
    await listener.handleLoyaltyCreditReverted(EVENT);
    expect(create.mock.calls[0][0]).toMatchObject({
      source_type: 'loyalty.credit_reverted', source_id: 7, accounting_entity_id: 25,
    });
    expect(linesOf(create)).toEqual([['280505', 10_000, 0], ['529515', 0, 10_000]]);
  });

  it('si el asiento del premio sigue pendiente, el retiro lo espera', async () => {
    const { listener, create, recordFailure } = build({ pending: true });
    await listener.handleLoyaltyCreditReverted(EVENT);
    expect(create).not.toHaveBeenCalled();
    expect(recordFailure.mock.calls[0][0]).toMatchObject({ source_type: 'loyalty.credit_reverted', source_id: 7 });
    expect(recordFailure.mock.calls[0][1].message).toContain('la entrega del premio en saldo a favor');
  });

  it('sin asiento del premio no hay nada que deshacer', async () => {
    const { listener, create, recordFailure } = build();
    await listener.handleLoyaltyCreditReverted(EVENT);
    expect(create).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it('con los asientos de billetera apagados no registra nada', async () => {
    const { listener, create } = build({}, false);
    await listener.handleLoyaltyCreditGranted(EVENT);
    expect(create).not.toHaveBeenCalled();
  });
});
