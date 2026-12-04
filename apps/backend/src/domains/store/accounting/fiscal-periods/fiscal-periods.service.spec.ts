import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalPeriodsService } from './fiscal-periods.service';

/**
 * FQ6 · RQ6.7: «Cerrar periodo» shows a PreflightResult before closing.
 */
describe('FiscalPeriodsService.closePreflight · FQ6', () => {
  const ctx = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_owner: false,
    is_super_admin: false,
  };
  const period = {
    id: 2,
    name: 'Febrero 2027',
    status: 'open',
    accounting_entity_id: 77,
    start_date: new Date('2027-02-01T00:00:00.000Z'),
    end_date: new Date('2027-02-28T00:00:00.000Z'),
  };

  const build = (counts: { drafts: number; reconciliations: number; vat: number; unposted: number }) => {
    const prisma: any = {
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue(period) },
      accounting_entries: { count: jest.fn().mockResolvedValue(counts.drafts) },
      bank_reconciliations: { count: jest.fn().mockResolvedValue(counts.reconciliations) },
      tax_declaration_drafts: { count: jest.fn().mockResolvedValue(counts.vat) },
    };
    const scope: any = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 77 }),
    };
    const unposted: any = {
      summarize: jest.fn().mockResolvedValue({
        auto_accounting_enabled: false,
        sales: counts.unposted,
        purchases: 0,
        payments: 1,
        total: counts.unposted + 1,
        message: 'x',
      }),
    };
    return { prisma, unposted, service: new FiscalPeriodsService(prisma, scope, unposted) };
  };

  it('drafts block and the other findings are warnings', async () => {
    const { service, prisma } = build({ drafts: 2, reconciliations: 1, vat: 1, unposted: 4 });

    const result = await RequestContextService.run(ctx, () => service.closePreflight(2));

    expect(result.can_proceed).toBe(false);
    expect(result.checks).toEqual([
      {
        code: 'draft_entries',
        severity: 'blocking',
        count: 2,
        message: 'Hay 2 asientos en borrador en Febrero 2027. Contabilízalos o elimínalos antes de cerrar.',
      },
      {
        code: 'unposted_documents',
        severity: 'warning',
        count: 5,
        message:
          'Hay documentos del periodo sin asiento: 4 ventas, 0 compras y 1 pagos. Al cerrar, ya no se podrán contabilizar en este mes.',
      },
      {
        code: 'unfinished_reconciliations',
        severity: 'warning',
        count: 1,
        message: 'Hay 1 conciliaciones bancarias del periodo sin terminar.',
      },
      {
        code: 'vat_draft_pending',
        severity: 'warning',
        count: 1,
        message: 'El borrador de IVA que cubre Febrero 2027 no está aprobado.',
      },
    ]);
    expect(prisma.tax_declaration_drafts.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        declaration_type: 'vat',
        accounting_entity_id: 77,
        period_start: { lte: period.end_date },
        period_end: { gte: period.start_date },
      }),
    });
  });

  it('only warnings: the person may close', async () => {
    const { service } = build({ drafts: 0, reconciliations: 0, vat: 1, unposted: 0 });

    const result = await RequestContextService.run(ctx, () => service.closePreflight(2));

    expect(result.can_proceed).toBe(true);
    expect(result.checks.map((c) => c.code)).toEqual(['unposted_documents', 'vat_draft_pending']);
  });
});
