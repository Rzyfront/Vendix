import { ExpensesService } from './expenses.service';
import { RequestContextService } from '@common/context/request-context.service';
import { requestApproval } from '../workflows/gates/approval-gate';
import { expenseApprovalGateInput } from './expense-approval-gate';

jest.mock('../workflows/gates/approval-gate', () => ({
  requestApproval: jest.fn(),
}));
jest.mock('./expense-approval-gate', () => ({
  expenseApprovalGateInput: jest.fn(),
}));
jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn(),
}));

describe('ExpensesService date-only range (QUI-552)', () => {
  let service: ExpensesService;
  let prisma: any;

  const START = new Date('2026-08-01T00:00:00.000Z');
  const END = new Date('2026-08-03T23:59:59.999Z');

  beforeEach(() => {
    prisma = {
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { general: { timezone: 'America/Bogota' } },
          stores: { timezone: 'America/Bogota' },
        }),
      },
      expenses: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest
          .fn()
          .mockResolvedValue({ _sum: { amount: 0 }, _count: { id: 0 } }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      expense_categories: { findMany: jest.fn().mockResolvedValue([]) },
    };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: 12,
      store_id: 1,
      is_super_admin: false,
      is_owner: false,
    } as any);
    service = new ExpensesService(prisma);
  });

  afterEach(() => jest.restoreAllMocks());

  const findAllWhere = () => prisma.expenses.findMany.mock.calls[0][0].where;

  describe('findAll', () => {
    it('includes the whole last day when both bounds are given', async () => {
      await service.findAll({
        date_from: '2026-08-01',
        date_to: '2026-08-03',
      } as any);
      expect(findAllWhere().expense_date).toEqual({ gte: START, lte: END });
    });

    it('applies only lte (end of day) with just date_to', async () => {
      await service.findAll({ date_to: '2026-08-03' } as any);
      expect(findAllWhere().expense_date).toEqual({ lte: END });
    });

    it('applies only gte (start of day) with just date_from', async () => {
      await service.findAll({ date_from: '2026-08-01' } as any);
      expect(findAllWhere().expense_date).toEqual({ gte: START });
    });

    it('does not filter by date without bounds', async () => {
      await service.findAll({} as any);
      expect(findAllWhere()).not.toHaveProperty('expense_date');
    });
  });

  describe('getExpensesSummary', () => {
    it('applies the filter with a single bound on aggregate and both groupBy', async () => {
      await service.getExpensesSummary(undefined, '2026-08-03');
      expect(
        prisma.expenses.aggregate.mock.calls[0][0].where.expense_date,
      ).toEqual({ lte: END });
      for (const call of prisma.expenses.groupBy.mock.calls) {
        expect(call[0].where.expense_date).toEqual({ lte: END });
      }
    });

    it('applies both bounds inclusively', async () => {
      await service.getExpensesSummary('2026-08-01', '2026-08-03');
      expect(
        prisma.expenses.aggregate.mock.calls[0][0].where.expense_date,
      ).toEqual({
        gte: START,
        lte: END,
      });
    });

    it('does not filter by date without bounds', async () => {
      await service.getExpensesSummary();
      expect(
        prisma.expenses.aggregate.mock.calls[0][0].where,
      ).not.toHaveProperty('expense_date');
      expect(prisma.expenses.groupBy.mock.calls[0][0].where).not.toHaveProperty(
        'expense_date',
      );
    });
  });

  describe('findAllCategories (r6 H9)', () => {
    it('adds the account name of the PUC the store posts to', async () => {
      prisma.expense_categories.findMany.mockResolvedValue([
        { id: 1, name: 'Arriendo', account_code: '513530' },
        { id: 2, name: 'Varios', account_code: null },
        { id: 3, name: 'Borrada', account_code: '519999' },
      ]);
      prisma.chart_of_accounts = {
        findMany: jest.fn().mockResolvedValue([
          { code: '513530', name: 'Arrendamientos' },
        ]),
      };
      const rows = await service.findAllCategories();
      expect(rows).toEqual([
        { id: 1, name: 'Arriendo', account_code: '513530', account_name: 'Arrendamientos' },
        { id: 2, name: 'Varios', account_code: null, account_name: null },
        { id: 3, name: 'Borrada', account_code: '519999', account_name: null },
      ]);
      expect(prisma.chart_of_accounts.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { code: { in: ['513530', '519999'] } },
        }),
      );
    });

    it('does not read the PUC when no category has an account', async () => {
      prisma.expense_categories.findMany.mockResolvedValue([
        { id: 2, name: 'Varios', account_code: null },
      ]);
      prisma.chart_of_accounts = { findMany: jest.fn() };
      const rows = await service.findAllCategories();
      expect(rows).toEqual([
        { id: 2, name: 'Varios', account_code: null, account_name: null },
      ]);
      expect(prisma.chart_of_accounts.findMany).not.toHaveBeenCalled();
    });

    it('the edited category comes back with its account name for the list', async () => {
      prisma.organizationWhere = { organization_id: 12 };
      prisma.expense_categories.findFirst = jest
        .fn()
        .mockResolvedValue({ id: 4, organization_id: 12, account_code: null });
      prisma.expense_categories.update = jest
        .fn()
        .mockResolvedValue({ id: 4, name: 'Arriendo', account_code: null });
      prisma.chart_of_accounts = { findMany: jest.fn() };
      const row = await service.updateCategory(4, { name: 'Arriendo' });
      expect(row).toEqual({
        id: 4,
        name: 'Arriendo',
        account_code: null,
        account_name: null,
      });
    });
  });
  /**
   * r7 H7 — Como encargado de la tienda B, quiero renombrar una categoría de
   * gasto compartida por la organización cuya cuenta (513530) solo existe en
   * el plan de la tienda A, sin que se me pida vaciar la cuenta (eso le
   * quitaría la cuenta también a la tienda A). Una cuenta NUEVA sí se valida.
   */
  describe('updateCategory desde otra entidad (r7 H7)', () => {
    beforeEach(() => {
      prisma.organizationWhere = { organization_id: 12 };
      prisma.expense_categories.findFirst = jest
        .fn()
        .mockResolvedValue({ id: 4, organization_id: 12, account_code: '513530' });
      prisma.expense_categories.update = jest.fn(async ({ data }: any) => ({
        id: 4,
        name: data.name,
        account_code: data.account_code ?? '513530',
      }));
      // The plan of store B does not have 513530.
      prisma.chart_of_accounts = {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      };
    });

    it('renombrar reenviando la misma cuenta no la valida otra vez y la conserva', async () => {
      await service.updateCategory(4, { name: 'Arriendo local', account_code: ' 513530 ' } as any);
      expect(prisma.chart_of_accounts.findFirst).not.toHaveBeenCalled();
      expect(prisma.expense_categories.update.mock.calls[0][0].data).toMatchObject({
        name: 'Arriendo local',
        account_code: '513530',
      });
    });

    it('una cuenta distinta que no existe en el plan sí se rechaza', async () => {
      const err: any = await service
        .updateCategory(4, { account_code: '513535' } as any)
        .catch((e) => e);
      expect(err.errorCode).toBe('ACC_ENTITY_ACCOUNT_001');
      expect(prisma.expense_categories.update).not.toHaveBeenCalled();
    });
  });

  describe('createCategory without organization context (r7 H1)', () => {
    it('rejects with ORG_CONTEXT_001 and does not write', async () => {
      (RequestContextService.getContext as jest.Mock).mockReturnValue({
        store_id: 1,
        is_super_admin: false,
        is_owner: false,
      } as any);
      prisma.expense_categories.create = jest.fn();
      await expect(
        service.createCategory({ name: 'Arriendo' } as any),
      ).rejects.toMatchObject({ errorCode: 'ORG_CONTEXT_001' });
      expect(prisma.expense_categories.create).not.toHaveBeenCalled();
    });
  });

  /** QUI-1270 — registrar un gasto. */
  describe('create (QUI-1270)', () => {
    const dto = { amount: 1000, description: 'Luz', expense_date: '2026-12-15' };

    beforeEach(() => {
      prisma.organizationWhere = { organization_id: 12 };
      prisma.expenses.create = jest.fn().mockResolvedValue({ id: 7, ...dto });
      prisma.$transaction = jest.fn((fn: any) => fn(prisma));
      prisma.expense_categories.findFirst = jest.fn().mockResolvedValue(null);
      (expenseApprovalGateInput as jest.Mock).mockReset().mockResolvedValue(null);
      (requestApproval as jest.Mock).mockReset();
    });

    it('saves without category, in the store and organization of the session', async () => {
      await expect(service.create(dto)).resolves.toMatchObject({ id: 7 });
      expect(prisma.expenses.create.mock.calls[0][0].data).toMatchObject({
        store_id: 1,
        organization_id: 12,
        category_id: undefined,
      });
    });

    it('a saved expense is not reported as failed when its approval request fails', async () => {
      (expenseApprovalGateInput as jest.Mock).mockResolvedValue({ entity_id: 7 });
      (requestApproval as jest.Mock).mockRejectedValue(new Error('busy'));
      const log = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);
      await expect(service.create(dto)).resolves.toMatchObject({ id: 7 });
      expect(requestApproval).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledTimes(1);
    });

    it('a category that no longer exists is named in the error and nothing is saved', async () => {
      const err: any = await service.create({ ...dto, category_id: 99 }).catch((e) => e);
      expect(err.errorCode).toBe('INV_FIND_001');
      expect(err.getResponse().message).toContain('La categoría elegida ya no existe');
      expect(prisma.expenses.create).not.toHaveBeenCalled();
    });
  });
});
