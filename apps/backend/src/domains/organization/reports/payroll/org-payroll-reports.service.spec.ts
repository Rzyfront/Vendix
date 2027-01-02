import { RequestContextService } from '@common/context/request-context.service';
import { OrgPayrollReportsService } from './org-payroll-reports.service';

/** RQ3.1 on the organization side: range by period_end, sum of runs, store-only employees. */
describe('OrgPayrollReportsService provisions (RQ3.1)', () => {
  const build = (fiscalScope: 'STORE' | 'ORGANIZATION') => {
    const itemsFind = jest.fn().mockResolvedValue([
      { employee_id: 1, provisions: { severance: 100, severance_interest: 10, bonus: 100, vacation: 50 } },
      { employee_id: 1, provisions: { severance: 100, severance_interest: 10, bonus: 100, vacation: 50 } },
    ]);
    const employeesFind = jest.fn().mockResolvedValue([
      { id: 1, first_name: 'Ana', last_name: 'Alvarez', hire_date: new Date('2024-01-01'), base_salary: 2000000 },
    ]);
    const orgPrisma: any = {
      getScopedWhere: jest.fn().mockResolvedValue({}),
      payroll_items: { findMany: itemsFind },
      employees: { findMany: employeesFind },
      withoutScope: () => ({ employees: { findMany: async () => [] } }),
    };
    const fiscal: any = { requireFiscalScope: jest.fn().mockResolvedValue(fiscalScope) };
    return { service: new OrgPayrollReportsService({} as any, orgPrisma, fiscal), itemsFind, employeesFind };
  };

  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      { user_id: 1, organization_id: 1, is_owner: true, is_super_admin: false } as any,
      fn,
    );

  it('sums the runs of the range and filters runs and employees by the store', async () => {
    const { service, itemsFind, employeesFind } = build('STORE');
    const rows = await run(() =>
      service.getPayrollProvisions({ date_from: '2026-01-01', date_to: '2026-06-30', store_id: 10 }),
    );
    expect(rows[0].severance).toBe(200);
    expect(rows[0].total_provisions).toBe(200 + 20 + 200 + 100);

    const runWhere = itemsFind.mock.calls[0][0].where.payroll_run;
    expect(runWhere.store_id).toBe(10);
    expect(runWhere.period_end.gte).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    expect(runWhere.period_end.lte).toEqual(new Date('2026-06-30T23:59:59.999Z'));
    expect(runWhere.period_start).toBeUndefined();
    expect(employeesFind.mock.calls[0][0].where.employee_stores).toEqual({ some: { store_id: 10 } });
  });

  it('with fiscal_scope ORGANIZATION and no store filter keeps the whole organization', async () => {
    const { service, itemsFind, employeesFind } = build('ORGANIZATION');
    await run(() => service.getPayrollProvisions({ date_from: '2026-01-01', date_to: '2026-06-30' }));
    expect(itemsFind.mock.calls[0][0].where.payroll_run.store_id).toBeUndefined();
    expect(employeesFind.mock.calls[0][0].where.employee_stores).toBeUndefined();
  });

  it('requires a store when fiscal_scope is STORE', async () => {
    const { service } = build('STORE');
    await expect(run(() => service.getPayrollProvisions({}))).rejects.toThrow('store_id is required');
  });
});
