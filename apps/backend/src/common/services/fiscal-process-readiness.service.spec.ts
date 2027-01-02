import { FiscalProcessReadinessService } from './fiscal-process-readiness.service';

/**
 * F1 · T1.0 (F1-R2, F1-R9) — una prueba por fila de la tabla de DT-38: listo,
 * y falta cada requisito. Los mensajes nombran el mes, nunca un id.
 */
describe('FiscalProcessReadinessService (F1 T1.0, tabla DT-38)', () => {
  const ctx = { organization_id: 1, store_id: 70 };

  function build(
    counts: Partial<Record<string, number>> = {},
    entity_id: number | null = 9,
  ) {
    const count = (model: string) =>
      jest.fn().mockResolvedValue(counts[model] ?? 1);
    const client = {
      chart_of_accounts: { count: count('chart_of_accounts') },
      fiscal_periods: { count: count('fiscal_periods') },
      employees: { count: count('employees'), findMany: jest.fn().mockResolvedValue([]) },
      withholding_concepts: { count: count('withholding_concepts') },
      uvt_values: { findMany: jest.fn().mockResolvedValue([]) },
      official_uvt_values: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            counts.official_uvt_values === 0
              ? null
              : { year: 2025, value_cop: 49799 },
          ),
      },
      fiscal_obligations: { count: count('fiscal_obligations') },
    };
    const prisma = { withoutScope: () => client } as any;
    const fiscalScope = {
      findFiscalAccountingEntityId: jest.fn().mockResolvedValue(entity_id),
    } as any;
    return {
      service: new FiscalProcessReadinessService(prisma, fiscalScope),
      client,
    };
  }

  const codes = (r: { missing: { code: string }[] }) =>
    r.missing.map((m) => m.code);

  describe('asiento manual', () => {
    it('listo con PUC y periodo abierto', async () => {
      const { service } = build();
      await expect(
        service.isProcessReady('manual_journal_entry', ctx),
      ).resolves.toMatchObject({
        ready: true,
        missing: [],
      });
    });

    it('sin plan de cuentas → «Carga el plan de cuentas» con su pantalla', async () => {
      const { service } = build({ chart_of_accounts: 0 });
      const r = await service.isProcessReady('manual_journal_entry', ctx);
      expect(r.ready).toBe(false);
      expect(r.missing).toEqual([
        {
          code: 'CHART_OF_ACCOUNTS',
          message: 'Carga el plan de cuentas.',
          action_route: '/admin/accounting/chart-of-accounts',
        },
      ]);
    });

    it('sin periodo para la fecha → «Abre el periodo de {mes}»', async () => {
      const { service, client } = build({ fiscal_periods: 0 });
      const r = await service.isProcessReady('manual_journal_entry', {
        ...ctx,
        date: new Date('2026-03-15T00:00:00Z'),
      });
      expect(r.missing).toEqual([
        {
          code: 'FISCAL_PERIOD',
          message: 'Abre el periodo de marzo de 2026.',
          action_route: '/admin/accounting/fiscal-periods',
        },
      ]);
      const where = client.fiscal_periods.count.mock.calls[0][0].where;
      expect(where.status).toBe('open');
      expect(where.start_date.lte).toEqual(new Date('2026-03-15T00:00:00Z'));
    });

    it('sin PUC ni periodo → los dos pendientes', async () => {
      const { service } = build({ chart_of_accounts: 0, fiscal_periods: 0 });
      const r = await service.isProcessReady('manual_journal_entry', ctx);
      expect(codes(r)).toEqual(['CHART_OF_ACCOUNTS', 'FISCAL_PERIOD']);
      expect(r.missing[1].message).toBe('Abre un periodo contable.');
    });

    it('cuenta las filas de la entidad y las legadas sin entidad', async () => {
      const { service, client } = build();
      await service.isProcessReady('manual_journal_entry', ctx);
      expect(client.chart_of_accounts.count.mock.calls[0][0].where).toEqual({
        organization_id: 1,
        OR: [{ accounting_entity_id: 9 }, { accounting_entity_id: null }],
        is_active: true,
        accepts_entries: true,
      });
    });
  });

  describe('liquidar y aprobar nómina', () => {
    it('listo con un empleado activo con salario en la tienda', async () => {
      const { service, client } = build();
      await expect(
        service.isProcessReady('payroll_settlement', ctx),
      ).resolves.toMatchObject({
        ready: true,
      });
      expect(client.employees.count.mock.calls[0][0].where).toMatchObject({
        organization_id: 1,
        status: 'active',
        employee_stores: { some: { store_id: 70, status: 'active' } },
      });
    });

    it('sin empleado → pendiente con la pantalla de empleados', async () => {
      const { service } = build({ employees: 0 });
      const r = await service.isProcessReady('payroll_settlement', ctx);
      expect(r.missing).toEqual([
        {
          code: 'PAYROLL_EMPLOYEE',
          message:
            'Registra al menos un empleado activo con contrato y salario.',
          action_route: '/admin/payroll/employees',
        },
      ]);
    });
  });

  describe('retención manual', () => {
    it('listo con concepto y UVT del año', async () => {
      const { service } = build();
      await expect(
        service.isProcessReady('withholding_apply', ctx),
      ).resolves.toMatchObject({
        ready: true,
      });
    });

    it('sin concepto', async () => {
      const { service } = build({ withholding_concepts: 0 });
      expect(
        codes(await service.isProcessReady('withholding_apply', ctx)),
      ).toEqual(['WITHHOLDING_CONCEPT']);
    });

    it('sin UVT del año pero con la anterior → listo (QUI-1207)', async () => {
      const { service } = build();
      const r = await service.isProcessReady('withholding_apply', {
        ...ctx,
        date: new Date('2026-06-01T00:00:00Z'),
      });
      expect(r.missing).toEqual([]);
    });

    it('sin ninguna UVT (ni anterior) → nombra el año', async () => {
      const { service } = build({ official_uvt_values: 0 });
      const r = await service.isProcessReady('withholding_apply', {
        ...ctx,
        date: new Date('2026-06-01T00:00:00Z'),
      });
      expect(r.missing).toEqual([
        {
          code: 'UVT_VALUE',
          message: 'Registra el valor de la UVT de 2026.',
          action_route: '/admin/accounting/taxes/withholding',
        },
      ]);
    });
  });

  describe('borrador de declaración', () => {
    it('listo con obligación configurada', async () => {
      const { service } = build();
      await expect(
        service.isProcessReady('tax_declaration_draft', ctx),
      ).resolves.toMatchObject({
        ready: true,
      });
    });

    it('sin obligación', async () => {
      const { service } = build({ fiscal_obligations: 0 });
      expect(
        codes(await service.isProcessReady('tax_declaration_draft', ctx)),
      ).toEqual(['FISCAL_OBLIGATION']);
    });

    it('sin entidad fiscal → falta la obligación (sin consultar)', async () => {
      const { service, client } = build({}, null);
      expect(
        codes(await service.isProcessReady('tax_declaration_draft', ctx)),
      ).toEqual(['FISCAL_OBLIGATION']);
      expect(client.fiscal_obligations.count).not.toHaveBeenCalled();
    });
  });

  it('ningún mensaje lleva identificadores internos (F1-R9)', async () => {
    const { service } = build({
      chart_of_accounts: 0,
      fiscal_periods: 0,
      employees: 0,
      withholding_concepts: 0,
      official_uvt_values: 0,
      fiscal_obligations: 0,
    });
    for (const p of [
      'manual_journal_entry',
      'payroll_settlement',
      'withholding_apply',
      'tax_declaration_draft',
    ] as const) {
      const r = await service.isProcessReady(p, ctx);
      for (const m of r.missing) {
        expect(m.message).not.toMatch(/\b(id|_id|\d{3,}[^\d])\b/i);
        expect(m.message).not.toMatch(/_/);
      }
    }
  });
});
