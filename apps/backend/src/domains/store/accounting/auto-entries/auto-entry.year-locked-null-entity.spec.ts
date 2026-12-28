import { VendixHttpException } from '../../../../common/errors';
import { AutoEntryService } from './auto-entry.service';

/**
 * C1 (Parte C, r4 H3) — a legacy open period with `accounting_entity_id = NULL`
 * must NOT accept entries once the year of the date has a closed annual close
 * (art. 57 C. Comercio). The year lock is checked against the entity itself,
 * independent of which period row would receive the entry.
 */
describe('AutoEntryService.createAutoEntry · año cerrado con período sin entidad (r4 H3)', () => {
  const event = {
    source_type: 'payment.received',
    source_id: 500,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    description: 'Cobro',
    entry_date: new Date('2026-03-15T00:00:00.000Z'),
    lines: [
      { account_code: '110505', description: 'Caja', debit_amount: 100, credit_amount: 0 },
      { account_code: '413595', description: 'Ingreso', debit_amount: 0, credit_amount: 100 },
    ],
  } as any;

  const build = (yearLocked: boolean) => {
    const tx: any = {
      accounting_entities: {
        findFirst: jest.fn().mockResolvedValue({ id: 77, scope: 'ORGANIZATION', store_id: null }),
      },
      fiscal_periods: {
        // No closed month; an OPEN legacy month with entity NULL covers the date.
        findFirst: jest.fn(async ({ where }: any) =>
          where.status === 'open'
            ? { id: 5, accounting_entity_id: null }
            : null,
        ),
      },
      fiscal_close_sessions: {
        findFirst: jest.fn().mockResolvedValue(yearLocked ? { id: 1, period_year: 2026 } : null),
      },
      chart_of_accounts: { findMany: jest.fn().mockResolvedValue([]) },
      accounting_entries: { create: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service = new AutoEntryService(
      { withoutScope: () => tx } as any,
      {} as any,
      // El libro de la organización es el vigente.
      { getFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION') } as any,
      { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    return { service, tx };
  };

  it('rejects with FISCAL_PERIOD_CLOSED and posts nothing', async () => {
    const { service, tx } = build(true);

    const error: any = await service.createAutoEntry(event, tx).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe('FISCAL_PERIOD_CLOSED');
    expect(tx.accounting_entries.create).not.toHaveBeenCalled();
  });

  it('control: with the year open it gets past the guard', async () => {
    const { service, tx } = build(false);

    const error: any = await service.createAutoEntry(event, tx).catch((e: unknown) => e);

    expect(error?.errorCode).not.toBe('FISCAL_PERIOD_CLOSED');
    expect(tx.fiscal_close_sessions.findFirst).toHaveBeenCalled();
  });
});
