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
    return { prisma, unposted, service: new FiscalPeriodsService(prisma, scope, { isYearLocked: jest.fn().mockResolvedValue(false) } as any, unposted) };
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


/**
 * C1 (Parte C) — Contabilidad es una capa delgada sobre el único cierre.
 */
describe('FiscalPeriodsService · C1 (cierre y reapertura por el ciclo de vida)', () => {
  const ctx = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_owner: true,
    is_super_admin: false,
  };
  const row = {
    id: 6,
    name: 'Octubre 2026',
    status: 'open',
    accounting_entity_id: 77,
    end_date: new Date('2026-10-31T00:00:00.000Z'),
  };

  const build = (lockedYear = false) => {
    const prisma: any = {
      fiscal_periods: {
        findFirst: jest.fn().mockResolvedValue(row),
        findMany: jest.fn().mockResolvedValue([
          row,
          { ...row, id: 7, end_date: new Date('2025-12-31T00:00:00.000Z') },
        ]),
      },
      fiscal_close_sessions: {
        findMany: jest.fn().mockResolvedValue([{ period_year: 2025 }]),
      },
    };
    const scope: any = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 77 }),
    };
    const lifecycle: any = {
      closePeriod: jest.fn().mockResolvedValue({ id: 6, status: 'closed' }),
      reopenPeriod: jest.fn().mockResolvedValue({ id: 6, status: 'open' }),
      isYearLocked: jest.fn().mockResolvedValue(lockedYear),
    };
    return { lifecycle, service: new FiscalPeriodsService(prisma, scope, lifecycle) };
  };

  it('close keeps the signature and delegates to closePeriod (accounting door)', async () => {
    const { service, lifecycle } = build();
    const result = await RequestContextService.run(ctx, () => service.close(6));
    expect(result).toEqual({ id: 6, status: 'closed' });
    expect(lifecycle.closePeriod).toHaveBeenCalledWith(6, {
      source: 'accounting',
      actorUserId: 9,
    });
  });

  it('reopen delegates to reopenPeriod with the reason', async () => {
    const { service, lifecycle } = build();
    await RequestContextService.run(ctx, () =>
      service.reopen(6, 'Ajuste de una factura que llegó tarde'),
    );
    expect(lifecycle.reopenPeriod).toHaveBeenCalledWith(6, {
      source: 'accounting',
      reason: 'Ajuste de una factura que llegó tarde',
      actorUserId: 9,
    });
  });

  it('findAll adds year_locked (additive) from the closed annual sessions', async () => {
    const { service } = build();
    const result: any[] = await RequestContextService.run(ctx, () => service.findAll());
    expect(result.map((p) => [p.id, p.year_locked])).toEqual([
      [6, false],
      [7, true],
    ]);
    expect(result[0].name).toBe('Octubre 2026');
  });
});
