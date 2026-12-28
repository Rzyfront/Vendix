import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * r2 H1 — the settlement drains the payroll provisions. Before the defaults
 * moved to auxiliaries, payroll credited the 4-digit groupings (2510, 2515,
 * 2520, 2525). After the migration the mapping points to 251005, 251505,
 * 252005 and 252505. The available balance must count both, so a settlement
 * after the deploy drains the historic liability instead of booking the whole
 * amount again as expense (`provision_shortfall`).
 */
describe('AutoEntryService · saldo de provisión en la familia de 4 dígitos (r2 H1)', () => {
  type Account = { id: number; code: string; accounting_entity_id: number | null };
  const PUC: Account[] = [
    { id: 1, code: '2510', accounting_entity_id: 10 },
    { id: 2, code: '251005', accounting_entity_id: 10 },
    { id: 3, code: '2515', accounting_entity_id: 10 },
    { id: 4, code: '251505', accounting_entity_id: 10 },
    { id: 5, code: '2505', accounting_entity_id: 10 },
    { id: 6, code: '250505', accounting_entity_id: 10 },
    { id: 7, code: '251010', accounting_entity_id: 10 },
    { id: 8, code: '251095', accounting_entity_id: 10 },
  ];

  const matches = (a: Account, where: any) => {
    const code = where.code;
    const codeOk =
      typeof code === 'string'
        ? a.code === code
        : code?.in
          ? code.in.includes(a.code)
          : code?.startsWith
            ? a.code.startsWith(code.startsWith)
            : true;
    const entityOk = where.OR
      ? where.OR.some(
          (o: any) => o.accounting_entity_id === a.accounting_entity_id,
        )
      : true;
    return codeOk && entityOk;
  };

  /** Posted credit balances by account id (credit − debit already netted). */
  const build = (
    ledger: Record<number, number>,
    rows: Record<string, string> = {},
  ) => {
    const codeOf = (key: string) =>
      rows[key] ?? DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
    const db = {
      // Nunca cambió de modo fiscal: un solo libro.
      fiscal_scope_audit_log: { findFirst: jest.fn().mockResolvedValue(null) },
      accounting_entities: {
        findFirst: jest.fn().mockResolvedValue({ id: 10 }),
      },
      chart_of_accounts: {
        findFirst: jest.fn(async ({ where }: any) =>
          PUC.find((a) => matches(a, where)) ?? null,
        ),
        findMany: jest.fn(async ({ where }: any) =>
          PUC.filter((a) => matches(a, where)),
        ),
      },
      accounting_entry_lines: {
        aggregate: jest.fn(async ({ where }: any) => {
          const ids: number[] =
            where.account_id?.in ?? [where.account_id].filter(Boolean);
          const credit = ids.reduce((s, id) => s + (ledger[id] ?? 0), 0);
          return { _sum: { credit_amount: credit, debit_amount: 0 } };
        }),
      },
    };
    const prisma = { withoutScope: () => db };
    const mapping = {
      resolveForPosting: jest.fn(async (_o: number, key: string) => {
        const code = codeOf(key);
        return code ? { account_code: code, source: 'default' } : null;
      }),
      resolve: jest.fn(async ({ mapping_key }: { mapping_key: string }) => {
        const code = codeOf(mapping_key);
        return code ? { account_code: code, configured_code: code, source: 'default' } : null;
      }),
    };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }) } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const create = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    return { service, create, db };
  };

  const settlement = {
    settlement_id: 9,
    settlement_number: 'LIQ-9',
    organization_id: 1,
    store_id: 3,
    accounting_entity_id: 10,
    employee_name: 'Ana',
    severance: 500000,
    severance_interest: 60000,
    bonus: 0,
    vacation: 0,
    pending_salary: 0,
    indemnification: 0,
  };
  const shortfallCode =
    DEFAULT_ACCOUNT_MAPPINGS['settlement.approved.provision_shortfall'].code;

  it('provisión histórica en 2510/2515 y mapeo en 251005/251505: drena el pasivo sin exceso a gasto', async () => {
    const { service, create } = build({ 1: 500000, 3: 60000 });
    await service.onSettlementApproved(settlement);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines.find((l: any) => l.account_code === shortfallCode)).toBeUndefined();
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: '251005', debit_amount: 500000 }),
        expect.objectContaining({ account_code: '251505', debit_amount: 60000 }),
      ]),
    );
    const debit = lines.reduce((s: number, l: any) => s + l.debit_amount, 0);
    const credit = lines.reduce((s: number, l: any) => s + l.credit_amount, 0);
    expect(debit).toBe(credit);
  });

  it('suma la agrupación y la auxiliar: 300.000 históricos + 200.000 nuevos cubren 500.000', async () => {
    const { service, create } = build({ 1: 300000, 2: 200000, 3: 60000 });
    await service.onSettlementApproved(settlement);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines.find((l: any) => l.account_code === shortfallCode)).toBeUndefined();
  });

  it('no cuenta saldos de otra familia (2505 salarios) como provisión', async () => {
    const { service, create } = build({ 5: 900000, 6: 900000, 3: 60000 });
    await service.onSettlementApproved(settlement);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: shortfallCode, debit_amount: 500000 }),
      ]),
    );
  });
  it('r5 H4: el saldo de una auxiliar hermana (251010 retroactivas) no cubre la cesantía Ley 50', async () => {
    const { service, create } = build({ 2: 100000, 7: 400000, 4: 60000 });
    await service.onSettlementApproved(settlement);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: '251005', debit_amount: 100000 }),
        expect.objectContaining({ account_code: shortfallCode, debit_amount: 400000 }),
      ]),
    );
    expect(lines.find((l: any) => l.account_code === '251010')).toBeUndefined();
  });

  it('lleva el auxilio de los días pendientes a la cuenta que usa la nómina (QUI-1126)', async () => {
    const pending = {
      ...settlement,
      severance: 0,
      severance_interest: 0,
      pending_salary: 1_000_000,
    };
    const split = build({});
    await split.service.onSettlementApproved({
      ...pending,
      pending_transport_subsidy: 124_547.5,
    });
    const { lines } = split.create.mock.calls[0][0] as any;
    expect(
      lines.map((l: any) => [l.account_code, l.debit_amount, l.credit_amount]),
    ).toEqual([
      ['510506', 875_452.5, 0],
      ['510527', 124_547.5, 0],
      ['250505', 0, 1_000_000],
    ]);

    // Without the breakdown the whole amount stays on salaries, as before.
    const whole = build({});
    await whole.service.onSettlementApproved(pending);
    expect(
      (whole.create.mock.calls[0][0] as any).lines.map((l: any) => [
        l.account_code,
        l.debit_amount,
      ]),
    ).toEqual([
      ['510506', 1_000_000],
      ['250505', 0],
    ]);
  });

  it('QUI-1454: la fecha elegida solo mueve el asiento; lo provisionado se descuenta igual', async () => {
    const post = async (expense_date?: Date) => {
      const { service, create } = build({ 2: 300000, 4: 60000 });
      await service.onSettlementApproved({ ...settlement, expense_date });
      return create.mock.calls[0][0] as any;
    };
    const today = await post();
    // Sin fecha elegida ni hora de aprobación, el asiento usa la de hoy.
    expect(today.entry_date).toBeUndefined();
    expect(
      today.lines.map((l: any) => [l.account_code, l.debit_amount, l.credit_amount]),
    ).toEqual([
      ['251005', 300000, 0],
      [shortfallCode, 200000, 0],
      ['251505', 60000, 0],
      ['250505', 0, 560000],
    ]);
    for (const day of ['2026-11-28', '2026-12-01', '2026-12-05']) {
      const chosen = await post(new Date(day));
      // La fecha viaja en el asiento: es lo que guarda la bandeja para el reintento.
      expect(chosen.entry_date).toEqual(new Date(day));
      expect(chosen.lines).toEqual(today.lines);
    }
  });

  it('con las dos fechas manda la elegida, no el día de la aprobación', async () => {
    const approved_at = new Date('2026-12-16T15:00:00.000Z');
    const post = async (expense_date?: Date) => {
      const { service, create } = build({ 2: 500000, 4: 60000 });
      (service as any).store_tz_cache.set(3, 'America/Bogota');
      await service.onSettlementApproved({ ...settlement, approved_at, expense_date });
      return (create.mock.calls[0][0] as any).entry_date;
    };
    expect(await post(new Date('2026-11-28'))).toEqual(new Date('2026-11-28'));
    expect(await post()).toEqual(new Date('2026-12-16'));
  });

  it('drains the provision on the account the payroll accrual credited when the merchant remapped it', async () => {
    // Payroll accrued severance on 251095 (merchant row on
    // `payroll.approved.severance_payable`); the settlement must drain that
    // same account instead of reading 251005 and booking a shortfall.
    const { service, create } = build(
      { 8: 500000, 3: 60000 },
      { 'payroll.approved.severance_payable': '251095' },
    );
    await service.onSettlementApproved(settlement);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines.find((l: any) => l.account_code === shortfallCode)).toBeUndefined();
    expect(lines.find((l: any) => l.account_code === '251005')).toBeUndefined();
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: '251095', debit_amount: 500000 }),
        expect.objectContaining({ account_code: '251505', debit_amount: 60000 }),
      ]),
    );
    const debit = lines.reduce((s: number, l: any) => s + l.debit_amount, 0);
    const credit = lines.reduce((s: number, l: any) => s + l.credit_amount, 0);
    expect(debit).toBe(credit);
  });
});
