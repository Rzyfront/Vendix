import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * r7 H1/H2 — the payroll payment and the final settlement must drain each
 * liability on the same auxiliary the accrual credited. Before, the payment
 * debited every contribution (EPS, ARL, SENA, ICBF, CCF) to 237005 while the
 * accrual credited five different auxiliaries, and the settlement credited the
 * pension deduction to 237005 (EPS). Every 2370xx/2380xx/2505xx balance must be
 * zero after accrual + payment, both with the system defaults and with a
 * merchant who mapped a liability to another auxiliary.
 */
describe('AutoEntryService · nómina cuadra por subcuenta entre causación y pago (r7 H1/H2)', () => {
  type Line = {
    account_code: string;
    debit_amount: number;
    credit_amount: number;
  } | null;

  const item = {
    payroll_item_id: 1,
    employee_id: 7,
    primary_store_id: null,
    cost_center: 'administrative',
    cost_center_id: null,
    employee_name: 'Ana Pérez',
    employee_document: '123',
    total_earnings: 2_000_000,
    total_deductions: 160_000,
    net_pay: 1_840_000,
    earnings: { total: 2_000_000 },
    deductions: { health: 80_000, pension: 80_000, total: 160_000 },
    employer_costs: {
      health: 170_000,
      pension: 240_000,
      arl: 10_440,
      sena: 40_000,
      icbf: 60_000,
      compensation_fund: 80_000,
    },
    provisions: {},
  };

  const build = (overrides: Record<string, string> = {}) => {
    const prisma: any = {
      withoutScope: () => ({
        payroll_runs: {
          findFirst: jest.fn().mockResolvedValue({
            id: 50,
            accounting_entity_id: 10,
            payroll_number: 'NOM-1',
            accounting_entry_id: 900,
          }),
        },
        accounting_entry_failures: { findMany: jest.fn().mockResolvedValue([]) },
        accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
    };
    // Cost-center expense lines pick their key from the configured rows; an
    // override here counts as a merchant row.
    const resolveForPosting = jest.fn(async (_org: number, key: string) => {
      const code = overrides[key] ?? DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
      if (!code) return null;
      return { account_code: code, source: overrides[key] ? 'store' : 'default' };
    });
    const service = new AutoEntryService(
      prisma,
      { resolveForPosting, configuredMapping: resolveForPosting } as any,
      {} as any,
      {} as any,
      { recordFailure: jest.fn() } as any,
    );
    const codeOf = (key: string) =>
      overrides[key] ?? DEFAULT_ACCOUNT_MAPPINGS[key]?.code ?? null;
    jest
      .spyOn(service as any, 'resolveAccountLine')
      .mockImplementation(
        async (_org: any, key: any, _d: any, debit: any, credit: any) => {
          const code = codeOf(key as string);
          return code
            ? { account_code: code, debit_amount: debit, credit_amount: credit }
            : null;
        },
      );
    jest.spyOn(service as any, 'postPayrollAccrual').mockResolvedValue(null);
    jest
      .spyOn(service as any, 'loadPayrollAccrualItems')
      .mockResolvedValue([item]);
    const created: Line[][] = [];
    jest
      .spyOn(service, 'createAutoEntry')
      .mockImplementation(async (event: any) => {
        created.push(event.lines);
        return { id: 1 } as any;
      });
    return { service, created };
  };

  /** credit − debit per account, keeping only liabilities 2xxx. */
  const liabilityBalances = (lines: Line[]) => {
    const balance = new Map<string, number>();
    for (const l of lines) {
      if (!l || !l.account_code.startsWith('2')) continue;
      balance.set(
        l.account_code,
        (balance.get(l.account_code) ?? 0) + l.credit_amount - l.debit_amount,
      );
    }
    return balance;
  };

  const accrualAndPayment = async (overrides?: Record<string, string>) => {
    const { service, created } = build(overrides);
    const accrual: Line[] = await (service as any).buildPayrollAccrualLinesForItem(
      1,
      2,
      item,
    );
    await service.onPayrollPaid({ payroll_run_id: 50, organization_id: 1, store_id: 2 });
    expect(created).toHaveLength(1);
    return { accrual, payment: created[0] };
  };

  it('with the system defaults every 2505/2370xx/2380xx auxiliary is zero after paying', async () => {
    const { accrual, payment } = await accrualAndPayment();
    const accrued = liabilityBalances(accrual);
    // The accrual really splits contributions across auxiliaries.
    expect([...accrued.keys()].sort()).toEqual(
      ['237005', '237006', '237025', '237030', '237035', '238030', '250505'].sort(),
    );
    const after = liabilityBalances([...accrual, ...payment]);
    for (const [code, value] of after) expect([code, value]).toEqual([code, 0]);
    // The payment balances against the bank.
    const debit = payment.reduce((s, l) => s + (l?.debit_amount ?? 0), 0);
    const credit = payment.reduce((s, l) => s + (l?.credit_amount ?? 0), 0);
    expect(debit).toBe(credit);
  });

  it('a merchant who maps ARL to another auxiliary still sees it drained there', async () => {
    const { accrual, payment } = await accrualAndPayment({
      'payroll.approved.arl_payable': '237010',
    });
    const after = liabilityBalances([...accrual, ...payment]);
    expect(after.get('237010')).toBe(0);
    expect(after.get('237005')).toBe(0);
  });

  /**
   * r8 H1 — Como contador, quiero que el FSP de un empleado de 5 SMMLV vaya
   * con la pensión (238030) y que una libranza vaya a 2370 «Otras deducciones
   * de nómina», para que 2365 Retención en la fuente cuadre con el formulario
   * 350 y los certificados de retención.
   */
  it('FSP y libranza: nada a 2365; el FSP va con la pensión y se drena al pagar', async () => {
    const withFsp = {
      ...item,
      total_earnings: 7_000_000,
      total_deductions: 280_000 + 280_000 + 70_000 + 150_000 + 100_000,
      net_pay: 7_000_000 - 880_000,
      earnings: { total: 7_000_000 },
      deductions: {
        health: 280_000,
        pension: 280_000,
        fsp: 70_000,
        retention: 150_000,
        other_deductions: [{ description: 'Libranza', amount: 100_000 }],
        total: 880_000,
      },
    };
    const { service, created } = build();
    (service as any).loadPayrollAccrualItems.mockResolvedValue([withFsp]);
    const accrual: Line[] = await (service as any).buildPayrollAccrualLinesForItem(1, 2, withFsp);
    await service.onPayrollPaid({ payroll_run_id: 50, organization_id: 1, store_id: 2 });
    const credits = (code: string) =>
      accrual
        .filter((l): l is NonNullable<Line> => !!l && l.account_code === code)
        .reduce((s, l) => s + l.credit_amount, 0);
    // Only the labor withholding at source lands in 2365.
    const in2365 = accrual.filter((l) => l?.account_code.startsWith('2365'));
    expect(in2365.map((l) => [l!.account_code, l!.credit_amount])).toEqual([['236505', 150_000]]);
    // Employee pension + FSP, plus the employer's pension (240.000).
    expect(credits('238030')).toBe(280_000 + 70_000 + 240_000);
    expect(credits('237095')).toBe(100_000);
    // The pension fund (pension + FSP) is drained by the payment.
    const after = liabilityBalances([...accrual, ...created[0]]);
    expect(after.get('238030')).toBe(0);
    // The accrual still balances.
    const debit = accrual.reduce((s, l) => s + (l?.debit_amount ?? 0), 0);
    const credit = accrual.reduce((s, l) => s + (l?.credit_amount ?? 0), 0);
    expect(debit).toBe(credit);
  });

  it('the settlement credits health to EPS and pension to AFP, each with its own key', async () => {
    const { service, created } = build();
    await service.onSettlementPaid({
      settlement_id: 3,
      settlement_number: 'LIQ-3',
      organization_id: 1,
      store_id: 2,
      employee_name: 'Ana Pérez',
      severance: 0,
      severance_interest: 0,
      bonus: 0,
      vacation: 0,
      pending_salary: 1_000_000,
      indemnification: 0,
      health_deduction: 40_000,
      pension_deduction: 40_000,
      net_settlement: 920_000,
    });
    const credits = Object.fromEntries(
      created[0]
        .filter((l): l is NonNullable<Line> => !!l && l.credit_amount > 0)
        .map((l) => [l.account_code, l.credit_amount]),
    );
    expect(credits).toEqual({ '237005': 40_000, '238030': 40_000, '111005': 920_000 });
  });
});
