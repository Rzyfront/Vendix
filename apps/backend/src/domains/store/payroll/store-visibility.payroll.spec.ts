import { RequestContextService } from '../../../common/context/request-context.service';
import { PayrollRunsService } from './payroll-runs/payroll-runs.service';
import { SettlementsService } from './settlements/settlements.service';
import { WithholdingTaxService } from '../withholding-tax/withholding-tax.service';

/**
 * F1 · T1.3 (F1-R4, F1-R7, F1-R10): corridas, liquidaciones y retenciones
 * de la tienda Norte (70) bajo fiscal_scope ORGANIZATION nunca traen filas de
 * Sur ni de la entidad; por id → 404. Las herramientas de Vex
 * (`list_payroll_runs`, `list_withholding_calculations`) leen con estos mismos
 * métodos. En STORE, la consulta es la base.
 */
describe('Nómina y retenciones de tienda por tienda (F1 T1.3)', () => {
  const STORE_CTX = {
    organization_id: 1,
    store_id: 70,
    app_type: 'STORE_ADMIN',
    is_super_admin: false,
    is_owner: true,
  } as any;
  const scope = (s: 'STORE' | 'ORGANIZATION') =>
    ({ getFiscalScope: jest.fn().mockResolvedValue(s) }) as any;
  const model = () => ({
    findMany: jest.fn().mockResolvedValue([]),
    findFirst: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockResolvedValue(0),
    aggregate: jest.fn().mockResolvedValue({ _sum: {}, _count: 0 }),
    groupBy: jest.fn().mockResolvedValue([]),
  });
  const run = <T>(fn: () => Promise<T>) => RequestContextService.run(STORE_CTX, fn);

  describe('PayrollRunsService', () => {
    it('ORGANIZATION: lista y estadísticas solo de la tienda', async () => {
      const prisma: any = { payroll_runs: model(), employees: model() };
      const service = new PayrollRunsService(prisma, scope('ORGANIZATION'));
      await run(() => service.findAll({} as any));
      expect(prisma.payroll_runs.findMany.mock.calls[0][0].where).toEqual({ store_id: 70 });
      expect(prisma.payroll_runs.count.mock.calls[0][0].where).toEqual({ store_id: 70 });
      await run(() => service.getStats());
      expect(prisma.payroll_runs.aggregate.mock.calls[0][0].where.store_id).toBe(70);
      expect(prisma.payroll_runs.groupBy.mock.calls[0][0].where).toEqual({ store_id: 70 });
    });

    it('ORGANIZATION: una corrida de otra tienda por id → 404', async () => {
      const prisma: any = { payroll_runs: model() };
      const service = new PayrollRunsService(prisma, scope('ORGANIZATION'));
      await expect(run(() => service.findOne(8))).rejects.toMatchObject({ status: 404 });
      expect(prisma.payroll_runs.findFirst.mock.calls[0][0].where).toEqual({
        AND: [{ id: 8 }, { store_id: 70 }],
      });
    });

    it('STORE: igual a la base (F1-R10)', async () => {
      const prisma: any = { payroll_runs: model() };
      const service = new PayrollRunsService(prisma, scope('STORE'));
      await run(() => service.findAll({} as any));
      expect(prisma.payroll_runs.findMany.mock.calls[0][0].where).toEqual({});
    });
  });

  describe('SettlementsService', () => {
    it('ORGANIZATION: liquidación de otra tienda → 404; lista filtrada', async () => {
      const prisma: any = { payroll_settlements: model() };
      const service = new SettlementsService(prisma, scope('ORGANIZATION'));
      await expect(run(() => service.findOne(4))).rejects.toMatchObject({ status: 404 });
      expect(prisma.payroll_settlements.findFirst.mock.calls[0][0].where).toEqual({
        AND: [{ id: 4 }, { store_id: 70 }],
      });
      await run(() => service.findAll({} as any));
      expect(prisma.payroll_settlements.findMany.mock.calls[0][0].where).toEqual({
        store_id: 70,
      });
    });
  });

  describe('WithholdingTaxService', () => {
    const build = (s: 'STORE' | 'ORGANIZATION') => {
      const prisma: any = {
        withholding_calculations: model(),
        withholding_concepts: model(),
        uvt_values: model(),
      };
      const service = new WithholdingTaxService(
        prisma,
        {} as any,
        {} as any,
        scope(s),
        {} as any,
        {} as any,
      );
      return { prisma, service };
    };

    it('ORGANIZATION: cálculos y estadísticas solo de la tienda', async () => {
      const { prisma, service } = build('ORGANIZATION');
      await run(() => service.findAllCalculations({ role: 'practiced' } as any));
      expect(prisma.withholding_calculations.findMany.mock.calls[0][0].where).toEqual({
        AND: [{ role: 'practiced' }, { store_id: 70 }],
      });
      await run(() => service.getStats());
      for (const call of prisma.withholding_calculations.aggregate.mock.calls) {
        expect(call[0].where.store_id).toBe(70);
      }
    });

    it('STORE: igual a la base', async () => {
      const { prisma, service } = build('STORE');
      await run(() => service.findAllCalculations({ role: 'practiced' } as any));
      expect(prisma.withholding_calculations.findMany.mock.calls[0][0].where).toEqual({
        role: 'practiced',
      });
    });
  });
});
