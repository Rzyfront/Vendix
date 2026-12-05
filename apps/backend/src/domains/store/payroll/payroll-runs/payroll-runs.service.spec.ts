import { PayrollRunsService } from './payroll-runs.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';

describe('PayrollRunsService — payroll numbering per organization (N-07)', () => {
  const dto: any = {
    frequency: 'monthly',
    period_start: '2026-06-01',
    period_end: '2026-06-30',
  };
  const year = new Date().getFullYear();

  const build = (org_numbers: string[], entity_id: number) => {
    const create = jest
      .fn()
      .mockImplementation(({ data }: any) => Promise.resolve({ id: 1, ...data }));
    // The scoped client only sees the current entity (empty for a new store).
    const scoped_findFirst = jest.fn().mockResolvedValue(null);
    const unscoped = {
      payroll_runs: {
        findMany: jest
          .fn()
          .mockImplementation(({ where }: any) =>
            Promise.resolve(
              org_numbers
                .filter((n) => n.startsWith(where.payroll_number.startsWith))
                .map((payroll_number) => ({ payroll_number })),
            ),
          ),
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: any) =>
            Promise.resolve(
              org_numbers.includes(where.payroll_number) ? { id: 99 } : null,
            ),
          ),
      },
    };
    const prisma: any = {
      stores: { findFirst: jest.fn().mockResolvedValue({ id: 20 }) },
      payroll_runs: { create, findFirst: scoped_findFirst },
      withoutScope: jest.fn().mockReturnValue(unscoped),
    };
    const fiscalScope: any = {
      resolveAccountingEntityForFiscal: jest
        .fn()
        .mockResolvedValue({ id: entity_id }),
    };
    return { service: new PayrollRunsService(prisma, fiscalScope), create };
  };

  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      {
        user_id: 9,
        organization_id: 1,
        store_id: 20,
        is_owner: false,
        is_super_admin: false,
      },
      fn,
    );

  it('numbers the first run of a second store after the organization\'s existing runs', async () => {
    const { service, create } = build(
      [`NOM-${year}-0001`, `NOM-${year}-0002`],
      2, // store B has its own accounting entity
    );

    await run(() => service.create(dto));

    expect(create.mock.calls[0][0].data.payroll_number).toBe(
      `NOM-${year}-0003`,
    );
    expect(create.mock.calls[0][0].data.accounting_entity_id).toBe(2);
  });

  it('starts at 0001 in an organization without runs', async () => {
    const { service, create } = build([], 1);

    await run(() => service.create(dto));

    expect(create.mock.calls[0][0].data.payroll_number).toBe(`NOM-${year}-0001`);
  });

  it('keeps rejecting an explicit duplicate number with PAYROLL_DUP_003', async () => {
    const { service, create } = build([`NOM-${year}-0001`], 1);

    await expect(
      run(() => service.create({ ...dto, payroll_number: `NOM-${year}-0001` })),
    ).rejects.toMatchObject({
      constructor: VendixHttpException,
      errorCode: 'PAYROLL_DUP_003',
    });
    expect(create).not.toHaveBeenCalled();
  });
});
