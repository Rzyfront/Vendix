import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalPeriodsService } from './fiscal-periods.service';
import { FiscalPeriodLifecycleService } from './fiscal-period-lifecycle.service';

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
    return { prisma, unposted, service: new FiscalPeriodsService(prisma, scope, { isYearLocked: jest.fn().mockResolvedValue(false), isRangeLocked: jest.fn().mockResolvedValue(false) } as any, unposted) };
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
    start_date: new Date('2026-10-01T00:00:00.000Z'),
    end_date: new Date('2026-10-31T00:00:00.000Z'),
  };

  const build = (lockedYear = false) => {
    const prisma: any = {
      fiscal_periods: {
        findFirst: jest.fn().mockResolvedValue(row),
        findMany: jest.fn().mockResolvedValue([
          row,
          {
            ...row,
            id: 7,
            start_date: new Date('2025-12-01T00:00:00.000Z'),
            end_date: new Date('2025-12-31T00:00:00.000Z'),
          },
          // r2 H1: a manual period crossing into 2026 while 2025 is closed.
          {
            ...row,
            id: 8,
            start_date: new Date('2025-12-15T00:00:00.000Z'),
            end_date: new Date('2026-01-15T00:00:00.000Z'),
          },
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
      isRangeLocked: jest.fn().mockResolvedValue(lockedYear),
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
      accountingEntityId: 77,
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
      accountingEntityId: 77,
    });
  });

  it('findAll adds year_locked (additive) from the closed annual sessions', async () => {
    const { service } = build();
    const result: any[] = await RequestContextService.run(ctx, () => service.findAll());
    expect(result.map((p) => [p.id, p.year_locked])).toEqual([
      [6, false],
      [7, true],
      [8, true],
    ]);
    expect(result[0].name).toBe('Octubre 2026');
  });

  it('findOne computes year_locked over the whole range (r2 H1)', async () => {
    const { service, lifecycle } = build(true);
    const result: any = await RequestContextService.run(ctx, () => service.findOne(6));
    expect(result.year_locked).toBe(true);
    expect(lifecycle.isRangeLocked).toHaveBeenCalledWith(77, row.start_date, row.end_date);
  });
});

/**
 * C1 (Parte C, r1 H2/H3) — crear, editar fechas y borrar un mes respetan el
 * año cerrado; borrar un mes que no está abierto es una reapertura encubierta.
 */
describe('FiscalPeriodsService · r1 H2/H3 (año cerrado y borrado)', () => {
  const ctx = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_owner: true,
    is_super_admin: false,
  };
  const month = {
    id: 6,
    name: '2026-07',
    status: 'open',
    organization_id: 1,
    accounting_entity_id: 77,
    start_date: new Date('2026-07-01T00:00:00.000Z'),
    end_date: new Date('2026-07-31T23:59:59.999Z'),
  };

  const build = (opts: { period?: any; lockedYears?: number[]; entries?: number } = {}) => {
    const lockedYears = opts.lockedYears ?? [];
    const findLocked = jest.fn(async ({ where }: any) => {
      const years: number[] =
        typeof where.period_year === 'number' ? [where.period_year] : where.period_year.in;
      const hit = years.find((y) => lockedYears.includes(y));
      return hit === undefined ? null : { id: 1, period_year: hit };
    });
    const prisma: any = {
      fiscal_periods: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.id === 6 ? (opts.period ?? month) : null,
        ),
        create: jest.fn().mockResolvedValue({ id: 8 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      accounting_entries: { count: jest.fn().mockResolvedValue(opts.entries ?? 0) },
      fiscal_close_sessions: { findFirst: findLocked },
      // r4 H4: manual writes run in a transaction that takes the year lock.
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn((cb: any) => cb(prisma)),
    };
    const scope: any = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 77 }),
    };
    const lifecycle = new FiscalPeriodLifecycleService(prisma);
    return { prisma, service: new FiscalPeriodsService(prisma, scope, lifecycle) };
  };
  const inCtx = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(ctx, fn).catch((e: any) => e);

  describe('remove', () => {
    it('a closed month -> FISCAL_PERIOD_DELETE_NOT_OPEN and nothing is deleted', async () => {
      const { service, prisma } = build({ period: { ...month, status: 'closed' } });
      const error: any = await inCtx(() => service.remove(6));
      expect(error?.errorCode).toBe('FISCAL_PERIOD_DELETE_NOT_OPEN');
      expect(error.getStatus()).toBe(409);
      expect(prisma.fiscal_periods.deleteMany).not.toHaveBeenCalled();
    });

    it('an open month of a locked year -> FISCAL_PERIOD_YEAR_LOCKED', async () => {
      const { service, prisma } = build({ lockedYears: [2026] });
      const error: any = await inCtx(() => service.remove(6));
      expect(error?.errorCode).toBe('FISCAL_PERIOD_YEAR_LOCKED');
      expect(prisma.fiscal_periods.deleteMany).not.toHaveBeenCalled();
    });

    it('a month with entries keeps rejecting with a code', async () => {
      const { service, prisma } = build({ entries: 3 });
      const error: any = await inCtx(() => service.remove(6));
      expect(error?.errorCode).toBe('SYS_CONFLICT_001');
      expect(prisma.fiscal_periods.deleteMany).not.toHaveBeenCalled();
    });

    it('an open month without entries in an open year is deleted', async () => {
      const { service, prisma } = build();
      await RequestContextService.run(ctx, () => service.remove(6));
      expect(prisma.fiscal_periods.deleteMany).toHaveBeenCalledWith({ where: { id: 6, status: "open" } });
    });
  });

  describe('create', () => {
    const dto = { name: '2026-08', start_date: '2026-08-01', end_date: '2026-08-31' } as any;

    it('in a locked year -> FISCAL_PERIOD_YEAR_LOCKED and nothing is created', async () => {
      const { service, prisma } = build({ lockedYears: [2026] });
      const error: any = await inCtx(() => service.create(dto));
      expect(error?.errorCode).toBe('FISCAL_PERIOD_YEAR_LOCKED');
      expect(prisma.fiscal_periods.create).not.toHaveBeenCalled();
    });

    it('a range that reaches a locked year -> FISCAL_PERIOD_YEAR_LOCKED', async () => {
      const { service, prisma } = build({ lockedYears: [2027] });
      const error: any = await inCtx(() =>
        service.create({ ...dto, end_date: '2027-01-31' }),
      );
      expect(error?.errorCode).toBe('FISCAL_PERIOD_YEAR_LOCKED');
      expect(prisma.fiscal_periods.create).not.toHaveBeenCalled();
    });

    it('in an open year creates the month open', async () => {
      const { service, prisma } = build({ lockedYears: [2025] });
      await RequestContextService.run(ctx, () => service.create(dto));
      expect(prisma.fiscal_periods.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ name: '2026-08', status: 'open', accounting_entity_id: 77 }),
        }),
      );
    });
  });

  describe('update', () => {
    it('moving the dates into a locked year -> FISCAL_PERIOD_YEAR_LOCKED', async () => {
      const { service, prisma } = build({ lockedYears: [2025] });
      const error: any = await inCtx(() =>
        service.update(6, { start_date: '2025-12-01', end_date: '2025-12-31' } as any),
      );
      expect(error?.errorCode).toBe('FISCAL_PERIOD_YEAR_LOCKED');
      expect(prisma.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it('moving the dates of a month that sits in a locked year -> FISCAL_PERIOD_YEAR_LOCKED', async () => {
      const { service, prisma } = build({ lockedYears: [2026] });
      const error: any = await inCtx(() =>
        service.update(6, { start_date: '2027-01-01', end_date: '2027-01-31' } as any),
      );
      expect(error?.errorCode).toBe('FISCAL_PERIOD_YEAR_LOCKED');
      expect(prisma.fiscal_periods.updateMany).not.toHaveBeenCalled();
    });

    it('renaming without touching dates keeps working in an open year', async () => {
      const { service, prisma } = build();
      await RequestContextService.run(ctx, () => service.update(6, { name: 'Julio' } as any));
      expect(prisma.fiscal_periods.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 6, status: 'open' }, data: { name: 'Julio' } }),
      );
    });
  });
});
