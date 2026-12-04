import { RequestContextService } from '../../../common/context/request-context.service';
import { JournalEntriesService } from './journal-entries/journal-entries.service';
import { JournalEntryFlowService } from './journal-entries/journal-entry-flow.service';
import { AccountingReportsService } from './reports/accounting-reports.service';

/**
 * F1 · T1.3 (F1-R4, F1-R10): en una organización con fiscal_scope
 * ORGANIZATION, la tienda Norte (70) nunca lee asientos de la tienda Sur ni de
 * la entidad; por id, un asiento de Sur → 404. En STORE, la consulta es la base.
 */
describe('Contabilidad de tienda: asientos por tienda (F1 T1.3)', () => {
  const STORE_CTX = {
    organization_id: 1,
    store_id: 70,
    app_type: 'STORE_ADMIN',
    is_super_admin: false,
    is_owner: true,
  } as any;

  const fiscalScope = (scope: 'STORE' | 'ORGANIZATION') =>
    ({ getFiscalScope: jest.fn().mockResolvedValue(scope) }) as any;

  function prismaMock() {
    return {
      accounting_entries: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
      },
      accounting_entry_lines: { groupBy: jest.fn().mockResolvedValue([]) },
      fiscal_periods: {
        findFirst: jest.fn().mockResolvedValue({ id: 3, status: 'open' }),
      },
    } as any;
  }

  const run = <T>(ctx: any, fn: () => Promise<T>) =>
    RequestContextService.run(ctx, fn);

  describe('JournalEntriesService', () => {
    it('ORGANIZATION: la lista trae solo los asientos de la tienda', async () => {
      const prisma = prismaMock();
      const service = new JournalEntriesService(
        prisma,
        fiscalScope('ORGANIZATION'),
      );
      await run(STORE_CTX, () => service.findAll({ search: 'x' } as any));
      const where = prisma.accounting_entries.findMany.mock.calls[0][0].where;
      expect(where.AND[1]).toEqual({ store_id: 70 });
      expect(where.AND[0].OR).toHaveLength(2);
      expect(prisma.accounting_entries.count.mock.calls[0][0].where).toEqual(
        where,
      );
    });

    it('ORGANIZATION: pedir por id un asiento de otra tienda → 404', async () => {
      const prisma = prismaMock();
      const service = new JournalEntriesService(
        prisma,
        fiscalScope('ORGANIZATION'),
      );
      await expect(
        run(STORE_CTX, () => service.findOne(55)),
      ).rejects.toMatchObject({
        status: 404,
      });
      expect(
        prisma.accounting_entries.findFirst.mock.calls[0][0].where,
      ).toEqual({
        AND: [{ id: 55 }, { store_id: 70 }],
      });
    });

    it('STORE: la consulta queda igual a la base (F1-R10)', async () => {
      const prisma = prismaMock();
      const service = new JournalEntriesService(prisma, fiscalScope('STORE'));
      await run(STORE_CTX, () => service.findAll({} as any));
      expect(prisma.accounting_entries.findMany.mock.calls[0][0].where).toEqual(
        {},
      );
      prisma.accounting_entries.findFirst.mockResolvedValue({ id: 55 });
      await run(STORE_CTX, () => service.findOne(55));
      expect(
        prisma.accounting_entries.findFirst.mock.calls[0][0].where,
      ).toEqual({ id: 55 });
    });

    it('petición de organización: sin filtro de tienda', async () => {
      const prisma = prismaMock();
      const scope = fiscalScope('ORGANIZATION');
      const service = new JournalEntriesService(prisma, scope);
      await run(
        { ...STORE_CTX, store_id: undefined, app_type: 'ORG_ADMIN' },
        () => service.findAll({} as any),
      );
      expect(prisma.accounting_entries.findMany.mock.calls[0][0].where).toEqual(
        {},
      );
      expect(scope.getFiscalScope).not.toHaveBeenCalled();
    });
  });

  describe('JournalEntriesService.create · tienda del contexto (r1 P2-6)', () => {
    const STOP = new Error('stop after resolving the entity');
    const scopeStopping = () =>
      ({
        getFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
        resolveAccountingEntityForFiscal: jest.fn().mockRejectedValue(STOP),
      }) as any;

    it('desde la tienda Norte, store_id de Sur en el body se ignora', async () => {
      const scope = scopeStopping();
      const service = new JournalEntriesService(prismaMock(), scope);
      await expect(
        run(STORE_CTX, () => service.create({ store_id: 80 } as any)),
      ).rejects.toBe(STOP);
      expect(scope.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({
        organization_id: 1,
        store_id: 70,
      });
    });

    it('desde la organización, store_id del body elige la tienda como hoy', async () => {
      const scope = scopeStopping();
      const service = new JournalEntriesService(prismaMock(), scope);
      await expect(
        run({ ...STORE_CTX, app_type: 'ORG_ADMIN', store_id: null }, () =>
          service.create({ store_id: 80 } as any),
        ),
      ).rejects.toBe(STOP);
      expect(scope.resolveAccountingEntityForFiscal).toHaveBeenCalledWith({
        organization_id: 1,
        store_id: 80,
      });
    });
  });

  describe('JournalEntryFlowService', () => {
    it('ORGANIZATION: publicar un asiento de otra tienda → 404', async () => {
      const prisma = prismaMock();
      const service = new JournalEntryFlowService(
        prisma,
        fiscalScope('ORGANIZATION'),
      );
      await expect(
        run(STORE_CTX, () => (service as any).getEntry(55)),
      ).rejects.toMatchObject({ status: 404 });
      expect(
        prisma.accounting_entries.findFirst.mock.calls[0][0].where,
      ).toEqual({
        AND: [{ id: 55 }, { store_id: 70 }],
      });
    });
  });

  describe('AccountingReportsService', () => {
    it('ORGANIZATION: el balance de prueba suma solo asientos de la tienda', async () => {
      const prisma = prismaMock();
      const service = new AccountingReportsService(
        prisma,
        fiscalScope('ORGANIZATION'),
      );
      jest
        .spyOn(service as any, 'validateFiscalPeriod')
        .mockResolvedValue({ id: 3 });
      await run(STORE_CTX, () =>
        service.getTrialBalance({ fiscal_period_id: 3 } as any),
      );
      const where = prisma.accounting_entries.findMany.mock.calls[0][0].where;
      expect(where.AND[0]).toMatchObject({
        fiscal_period_id: 3,
        status: { in: ['posted', 'voided'] },
      });
      // F9-R5 / P2-1: its entries, plus the entries holding a line of it;
      // the lines are then read by COALESCE(line.store_id, entry.store_id).
      expect(where.AND[1]).toEqual({
        OR: [
          { store_id: 70 },
          { accounting_entry_lines: { some: { store_id: 70 } } },
        ],
      });
    });

    it('STORE: el balance de prueba consulta igual que la base', async () => {
      const prisma = prismaMock();
      const service = new AccountingReportsService(
        prisma,
        fiscalScope('STORE'),
      );
      jest
        .spyOn(service as any, 'validateFiscalPeriod')
        .mockResolvedValue({ id: 3 });
      await run(STORE_CTX, () =>
        service.getTrialBalance({ fiscal_period_id: 3 } as any),
      );
      expect(prisma.accounting_entries.findMany.mock.calls[0][0].where).toEqual(
        {
          fiscal_period_id: 3,
          status: { in: ['posted', 'voided'] },
        },
      );
    });
  });
});
