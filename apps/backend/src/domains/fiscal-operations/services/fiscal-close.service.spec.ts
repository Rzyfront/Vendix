import { BadRequestException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FiscalCloseService } from './fiscal-close.service';
import { RequestContextService } from '../../../common/context/request-context.service';

describe('FiscalCloseService runChecks', () => {
  const context = {
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
  } as any;

  it('preserves audited manual overrides when a regenerated blocking check still fails', async () => {
    const session = {
      id: 10,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      status: 'blocked',
      period_year: 2026,
      period_month: 3,
      period_start: new Date('2026-03-01T00:00:00.000Z'),
      period_end: new Date('2026-03-31T00:00:00.000Z'),
      checks: [],
    };
    const tx = {
      fiscal_close_checks: {
        upsert: jest.fn(),
      },
      fiscal_close_sessions: {
        update: jest.fn().mockResolvedValue({ ...session, status: 'ready' }),
      },
    };
    const prisma = {
      fiscal_close_sessions: {
        findFirst: jest.fn().mockResolvedValue(session),
      },
      fiscal_close_checks: {
        findMany: jest.fn().mockResolvedValue([
          {
            check_key: 'dian_invoices_all_accepted',
            status: 'manually_overridden',
            metadata: { evidence_id: 55 },
          },
        ]),
      },
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const service = new FiscalCloseService(
      prisma as any,
      { emit: jest.fn() } as any,
      { logForResource: jest.fn() } as any,
      {} as any,
    );
    (service as any).evaluateChecks = jest.fn().mockResolvedValue([
      {
        check_key: 'dian_invoices_all_accepted',
        title: 'Facturación DIAN aceptada',
        description: 'No pendientes',
        blocking: true,
        status: 'failed',
        result_summary: 'Revisión pendiente: 1',
        metadata: { count: 1 },
      },
    ]);

    await service.runChecks([context], 10);

    expect(tx.fiscal_close_checks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          status: 'manually_overridden',
          metadata: expect.objectContaining({
            evidence_id: 55,
            latest_check_result: expect.objectContaining({
              status: 'failed',
              metadata: { count: 1 },
            }),
          }),
        }),
      }),
    );
    expect(tx.fiscal_close_sessions.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'ready',
          summary: expect.objectContaining({
            failures: 0,
            overrides: 1,
          }),
        }),
      }),
    );
  });
});

describe('FiscalCloseService close', () => {
  const context = {
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
  } as any;

  const baseSession = {
    id: 10,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    fiscal_period_id: 33,
    status: 'approved',
    period_year: 2026,
    period_month: 5,
    period_start: new Date('2026-05-01T00:00:00.000Z'),
    period_end: new Date('2026-05-31T00:00:00.000Z'),
  };

  const passedCheck = {
    id: 1,
    check_key: 'journal_entries_posted',
    title: 'Asientos contabilizados',
    blocking: true,
    status: 'passed',
    metadata: { count: 0 },
  };

  it('re-runs checks before closing and rejects when a blocking check now fails', async () => {
    const staleSession = { ...baseSession, checks: [passedCheck] };
    const blockedSession = {
      ...baseSession,
      status: 'blocked',
      checks: [{ ...passedCheck, status: 'failed' }],
    };
    const tx = {
      fiscal_close_checks: { upsert: jest.fn() },
      fiscal_close_sessions: {
        update: jest.fn().mockResolvedValue(blockedSession),
      },
      fiscal_periods: { findUnique: jest.fn() },
    };
    const lifecycle = { closePeriod: jest.fn() };
    const prisma = {
      fiscal_close_sessions: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(staleSession) // close() -> findOne
          .mockResolvedValueOnce(staleSession) // runChecks() -> findOne
          .mockResolvedValueOnce(blockedSession), // runChecks() -> findOne final
      },
      fiscal_close_checks: {
        findMany: jest.fn().mockResolvedValue([
          {
            check_key: 'journal_entries_posted',
            status: 'passed',
            metadata: null,
          },
        ]),
      },
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const eventEmitter = { emit: jest.fn() };
    const service = new FiscalCloseService(
      prisma as any,
      eventEmitter as any,
      { logForResource: jest.fn() } as any,
      lifecycle as any,
    );
    (service as any).evaluateChecks = jest.fn().mockResolvedValue([
      {
        check_key: 'journal_entries_posted',
        title: 'Asientos contabilizados',
        description: 'Sin borradores en el período',
        blocking: true,
        status: 'failed',
        result_summary: 'Revisión pendiente: 3',
        metadata: { count: 3 },
      },
    ]);

    let caught: any;
    await service.close([context], 10).catch((error) => (caught = error));

    expect(caught).toBeInstanceOf(BadRequestException);
    expect(caught.getResponse()).toMatchObject({
      error_code: 'FISCAL_CLOSE_BLOCKING_CHECKS_FAILED',
      details: { failed_checks: ['journal_entries_posted'] },
    });
    expect((service as any).evaluateChecks).toHaveBeenCalledTimes(1);
    // Solo la transacción de persistencia de runChecks; nunca la de cierre.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(lifecycle.closePeriod).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(
      'fiscal.close.closed',
      expect.anything(),
    );
  });

  it('closes the period when re-validated checks pass', async () => {
    const approvedSession = { ...baseSession, checks: [passedCheck] };
    const readySession = {
      ...baseSession,
      status: 'ready',
      checks: [passedCheck],
    };
    const closedSession = { ...baseSession, status: 'closed' };
    const tx = {
      fiscal_close_checks: { upsert: jest.fn() },
      fiscal_close_sessions: {
        update: jest.fn().mockResolvedValueOnce(readySession), // runChecks persistence
        updateMany: jest.fn().mockResolvedValue({ count: 1 }), // close transition
        findUniqueOrThrow: jest.fn().mockResolvedValue(closedSession),
      },
      fiscal_periods: {
        findUnique: jest.fn().mockResolvedValue({ status: 'open' }),
      },
    };
    const lifecycle = { closePeriod: jest.fn() };
    const prisma = {
      fiscal_close_sessions: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(approvedSession)
          .mockResolvedValueOnce(approvedSession)
          .mockResolvedValueOnce(readySession),
      },
      fiscal_close_checks: {
        findMany: jest.fn().mockResolvedValue([
          {
            check_key: 'journal_entries_posted',
            status: 'passed',
            metadata: null,
          },
        ]),
      },
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const eventEmitter = { emit: jest.fn() };
    const service = new FiscalCloseService(
      prisma as any,
      eventEmitter as any,
      { logForResource: jest.fn() } as any,
      lifecycle as any,
    );
    (service as any).evaluateChecks = jest.fn().mockResolvedValue([
      {
        check_key: 'journal_entries_posted',
        title: 'Asientos contabilizados',
        description: 'Sin borradores en el período',
        blocking: true,
        status: 'passed',
        result_summary: 'Sin hallazgos bloqueantes',
        metadata: { count: 0 },
      },
    ]);

    const result = await service.close([context], 10);

    expect(result.status).toBe('closed');
    expect((service as any).evaluateChecks).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    // C1 (Parte C): el mes se cierra con el único cierre de Contabilidad.
    expect(lifecycle.closePeriod).toHaveBeenCalledWith(
      33,
      expect.objectContaining({ tx, source: 'fiscal_close' }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'fiscal.close.closed',
      expect.objectContaining({ id: 10 }),
    );
  });

  it('does not block close when a still-failing blocking check has an audited manual override', async () => {
    const overriddenCheck = {
      id: 1,
      check_key: 'dian_invoices_all_accepted',
      title: 'Facturación DIAN aceptada',
      blocking: true,
      status: 'manually_overridden',
      metadata: { evidence_id: 55 },
    };
    const approvedSession = { ...baseSession, checks: [overriddenCheck] };
    const readySession = {
      ...baseSession,
      status: 'ready',
      checks: [overriddenCheck],
    };
    const closedSession = { ...baseSession, status: 'closed' };
    const tx = {
      fiscal_close_checks: { upsert: jest.fn() },
      fiscal_close_sessions: {
        update: jest.fn().mockResolvedValueOnce(readySession),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(closedSession),
      },
      fiscal_periods: {
        findUnique: jest.fn().mockResolvedValue({ status: 'open' }),
      },
    };
    const prisma = {
      fiscal_close_sessions: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(approvedSession)
          .mockResolvedValueOnce(approvedSession)
          .mockResolvedValueOnce(readySession),
      },
      fiscal_close_checks: {
        findMany: jest.fn().mockResolvedValue([
          {
            check_key: 'dian_invoices_all_accepted',
            status: 'manually_overridden',
            metadata: { evidence_id: 55 },
          },
        ]),
      },
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const service = new FiscalCloseService(
      prisma as any,
      { emit: jest.fn() } as any,
      { logForResource: jest.fn() } as any,
      { closePeriod: jest.fn() } as any,
    );
    (service as any).evaluateChecks = jest.fn().mockResolvedValue([
      {
        check_key: 'dian_invoices_all_accepted',
        title: 'Facturación DIAN aceptada',
        description: 'No pendientes',
        blocking: true,
        status: 'failed',
        result_summary: 'Revisión pendiente: 1',
        metadata: { count: 1 },
      },
    ]);

    const result = await service.close([context], 10);

    expect(result.status).toBe('closed');
    // El override auditado se preserva al re-persistir el check fallido.
    expect(tx.fiscal_close_checks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ status: 'manually_overridden' }),
      }),
    );
  });
});

describe('FiscalCloseService terminal sessions', () => {
  const context = {
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
  } as any;

  it.each(['closed', 'cancelled'])(
    'does not recheck a %s session',
    async (status) => {
      const session = {
        id: 10,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        status,
        checks: [],
      };
      const prisma = {
        fiscal_close_sessions: {
          findFirst: jest.fn().mockResolvedValue(session),
          update: jest.fn(),
        },
        $transaction: jest.fn(),
      };
      const audit = { logForResource: jest.fn() };
      const service = new FiscalCloseService(
        prisma as any,
        { emit: jest.fn() } as any,
        audit as any,
        {} as any,
      );
      (service as any).evaluateChecks = jest.fn();

      await expect(service.runChecks([context], 10)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect((service as any).evaluateChecks).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.fiscal_close_sessions.update).not.toHaveBeenCalled();
      expect(audit.logForResource).not.toHaveBeenCalled();
    },
  );

  it.each(['closed', 'cancelled'])(
    'does not approve a %s session',
    async (status) => {
      const session = {
        id: 10,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        status,
        checks: [],
      };
      const prisma = {
        fiscal_close_sessions: {
          findFirst: jest.fn().mockResolvedValue(session),
          update: jest.fn(),
        },
        $transaction: jest.fn(),
      };
      const audit = { logForResource: jest.fn() };
      const service = new FiscalCloseService(
        prisma as any,
        { emit: jest.fn() } as any,
        audit as any,
        {} as any,
      );
      (service as any).evaluateChecks = jest.fn();

      await expect(service.approveClose([context], 10)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect((service as any).evaluateChecks).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.fiscal_close_sessions.update).not.toHaveBeenCalled();
      expect(audit.logForResource).not.toHaveBeenCalled();
    },
  );
});

describe('FiscalCloseService evaluateChecks — inventory valuation', () => {
  const session = {
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    period_year: 2026,
    period_month: 3,
    period_start: new Date('2026-03-01T00:00:00.000Z'),
    period_end: new Date('2026-03-31T00:00:00.000Z'),
  };

  const build = (trackedProducts: number, snapshots: number) => {
    const count = (n = 0) => jest.fn().mockResolvedValue(n);
    const prisma = {
      fiscal_transmissions: { count: count() },
      payroll_runs: { count: count() },
      bank_reconciliations: { count: count() },
      inventory_valuation_snapshots: { count: count(snapshots) },
      fiscal_obligations: { count: count() },
      accounting_entries: { count: count() },
      accounting_entry_lines: { findMany: jest.fn().mockResolvedValue([]) },
      accounts_receivable: { count: count() },
      accounts_payable: { count: count() },
      products: { count: count(trackedProducts) },
    };
    const service = new FiscalCloseService(
      prisma as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
    );
    return { service, prisma };
  };

  const inventoryCheck = async (tracked: number, snapshots: number) => {
    const { service } = build(tracked, snapshots);
    const checks = await (service as any).evaluateChecks(session);
    return checks.find((c: any) => c.check_key === 'inventory_valuation_complete');
  };

  it('passes for a service business with no inventory-tracked products', async () => {
    expect((await inventoryCheck(0, 0)).status).toBe('passed');
  });

  it('still fails when there are tracked products and no valuation', async () => {
    expect((await inventoryCheck(3, 0)).status).toBe('failed');
  });

  it('passes when tracked products have a valuation snapshot', async () => {
    expect((await inventoryCheck(3, 1)).status).toBe('passed');
  });
});

describe('FiscalCloseService evaluateChecks — queries match the Prisma schema', () => {
  // Mocked delegates accept any `where`, so a misnamed field or relation only
  // fails against a real database. Parse the real schema and walk every
  // `where` the checks build, so a wrong name fails here instead.
  const schemaText = readFileSync(
    join(__dirname, '../../../../prisma/schema.prisma'),
    'utf8',
  );
  const models = new Map<string, Map<string, string>>();
  for (const match of schemaText.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const fields = new Map<string, string>();
    for (const line of match[2].split('\n')) {
      const field = line.trim().match(/^(\w+)\s+(\w+)/);
      if (field && !line.trim().startsWith('//')) fields.set(field[1], field[2]);
    }
    models.set(match[1], fields);
  }
  const RELATION_FILTERS = new Set(['is', 'isNot', 'some', 'every', 'none']);
  const LOGICAL = new Set(['AND', 'OR', 'NOT']);

  const unknownFields = (model: string, where: unknown, path = model): string[] => {
    const fields = models.get(model);
    if (!fields) return [`${path} (unknown model)`];
    if (!where || typeof where !== 'object') return [];
    const errors: string[] = [];
    for (const [key, value] of Object.entries(where as Record<string, unknown>)) {
      if (LOGICAL.has(key)) {
        for (const nested of Array.isArray(value) ? value : [value]) {
          errors.push(...unknownFields(model, nested, `${path}.${key}`));
        }
        continue;
      }
      const type = fields.get(key);
      if (!type) {
        errors.push(`${path}.${key}`);
        continue;
      }
      if (models.has(type) && value && typeof value === 'object') {
        const filters = Object.keys(value as object).filter((k) => RELATION_FILTERS.has(k));
        const targets = filters.length
          ? filters.map((k) => (value as Record<string, unknown>)[k])
          : [value];
        for (const target of targets) {
          errors.push(...unknownFields(type, target, `${path}.${key}`));
        }
      }
    }
    return errors;
  };

  it.each([
    ['store close', 2],
    ['organization close', null],
  ])('opens the %s of a month with inventory products using valid fields', async (_label, storeId) => {
    const session = {
      organization_id: 1,
      store_id: storeId,
      accounting_entity_id: 77,
      period_year: 2026,
      period_month: 3,
      period_start: new Date('2026-03-01T00:00:00.000Z'),
      period_end: new Date('2026-03-31T00:00:00.000Z'),
    };
    const delegates = [
      'fiscal_transmissions',
      'payroll_runs',
      'bank_reconciliations',
      'inventory_valuation_snapshots',
      'fiscal_obligations',
      'accounting_entries',
      'accounts_receivable',
      'accounts_payable',
      'products',
    ];
    const prisma: Record<string, Record<string, jest.Mock>> = {
      accounting_entry_lines: { findMany: jest.fn().mockResolvedValue([]) },
    };
    for (const name of delegates) {
      prisma[name] = { count: jest.fn().mockResolvedValue(name === 'products' ? 4 : 0) };
    }
    const service = new FiscalCloseService(
      prisma as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
    );

    const checks = await (service as any).evaluateChecks(session);

    const errors: string[] = [];
    for (const [model, methods] of Object.entries(prisma)) {
      for (const method of Object.values(methods)) {
        for (const [args] of method.mock.calls) {
          errors.push(...unknownFields(model, args?.where));
        }
      }
    }
    expect(errors).toEqual([]);
    const productWhere = prisma.products.count.mock.calls[0][0].where;
    expect(productWhere.stores).toEqual({
      organization_id: 1,
      ...(storeId ? { id: storeId } : {}),
    });
    expect(
      checks.find((c: any) => c.check_key === 'inventory_valuation_complete').status,
    ).toBe('failed');
  });
});

describe('FiscalCloseService · C1 (un solo cierre)', () => {
  const context = {
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
  } as any;
  const REASON = 'Ajuste de una factura que llegó tarde';
  const session = {
    id: 10,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    fiscal_period_id: 33,
    status: 'closed',
    close_type: 'monthly',
    period_year: 2026,
    period_month: 5,
    period_start: new Date('2026-05-01T00:00:00.000Z'),
    period_end: new Date('2026-05-31T00:00:00.000Z'),
    checks: [],
  };

  const build = (row: any, periodStatus = 'closed') => {
    const tx = {
      fiscal_periods: {
        findUnique: jest.fn().mockResolvedValue({ status: periodStatus }),
      },
      fiscal_close_sessions: {
        update: jest.fn().mockResolvedValue({ ...row, status: 'reopened' }),
      },
    };
    const prisma = {
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(row) },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const lifecycle = {
      reopenPeriod: jest.fn(),
      assertCanReopen: jest.fn(),
    };
    const audit = { logForResource: jest.fn() };
    const service = new FiscalCloseService(
      prisma as any,
      { emit: jest.fn() } as any,
      audit as any,
      lifecycle as any,
    );
    return { service, tx, lifecycle, prisma };
  };

  it('reopen of a month goes through the lifecycle (admin, reason, locked year)', async () => {
    const { service, tx, lifecycle } = build(session);
    await service.reopen([context], 10, { reason: REASON } as any);
    expect(lifecycle.reopenPeriod).toHaveBeenCalledWith(
      33,
      expect.objectContaining({ tx, reason: REASON, source: 'fiscal_close' }),
    );
    expect(tx.fiscal_close_sessions.update).toHaveBeenCalled();
  });

  it('reopen of an annual close is rejected: the year is irreversible (art. 57)', async () => {
    const { service, lifecycle, prisma } = build({
      ...session,
      close_type: 'annual',
      period_month: null,
    });
    const error: any = await service
      .reopen([context], 10, { reason: REASON } as any)
      .catch((e) => e);
    expect(error.getStatus()).toBe(409);
    expect(JSON.stringify(error.getResponse())).toContain('art. 57');
    expect(lifecycle.reopenPeriod).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('a session without a closed month applies the same admin/reason/year rule', async () => {
    const { service, lifecycle } = build({ ...session, fiscal_period_id: null });
    await service.reopen([context], 10, { reason: REASON } as any);
    expect(lifecycle.reopenPeriod).not.toHaveBeenCalled();
    expect(lifecycle.assertCanReopen).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: REASON,
        source: 'fiscal_close',
        accountingEntityId: 77,
        periodEnd: session.period_end,
      }),
    );
  });

  it('close: a second close that lost the race on the session does not close the month', async () => {
    const tx = {
      fiscal_close_sessions: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      fiscal_periods: { findUnique: jest.fn() },
    };
    const lifecycle = { closePeriod: jest.fn() };
    const service = new FiscalCloseService(
      { $transaction: jest.fn((cb) => cb(tx)) } as any,
      { emit: jest.fn() } as any,
      { logForResource: jest.fn() } as any,
      lifecycle as any,
    );
    (service as any).loadOne = jest.fn().mockResolvedValue({ ...session, status: 'approved' });
    (service as any).runChecks = jest.fn().mockResolvedValue({ checks: [] });

    await expect(service.close([context], 10)).rejects.toBeInstanceOf(BadRequestException);
    expect(lifecycle.closePeriod).not.toHaveBeenCalled();
  });

  it('close: a month already closed in Contabilidad does not block the session', async () => {
    const tx = {
      fiscal_close_sessions: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ ...session, status: 'closed' }),
      },
      fiscal_periods: {
        findUnique: jest.fn().mockResolvedValue({ status: 'closed' }),
      },
    };
    const lifecycle = { closePeriod: jest.fn() };
    const service = new FiscalCloseService(
      { $transaction: jest.fn((cb) => cb(tx)) } as any,
      { emit: jest.fn() } as any,
      { logForResource: jest.fn() } as any,
      lifecycle as any,
    );
    (service as any).loadOne = jest.fn().mockResolvedValue({ ...session, status: 'approved' });
    (service as any).runChecks = jest.fn().mockResolvedValue({ checks: [] });

    const result = await service.close([context], 10);
    expect(result.status).toBe('closed');
    expect(lifecycle.closePeriod).not.toHaveBeenCalled();
  });

  it('every check carries its fix_link_hint (additive) and the annual one only applies to the year', async () => {
    const { FISCAL_CLOSE_CHECKS } = await import('../constants/fiscal-close-checks');
    const hints = FISCAL_CLOSE_CHECKS.map((c) => c.fix_link_hint);
    expect(hints.every(Boolean)).toBe(true);
    expect(new Set(hints)).toEqual(
      new Set([
        'dian_invoices',
        'support_documents',
        'payroll_runs',
        'bank_reconciliations',
        'inventory_valuation',
        'tax_declarations',
        'journal_entries',
        'trial_balance',
        'receivables',
        'payables',
        'fiscal_periods',
      ]),
    );

    const counts = (months: number) => {
      const prisma: any = {
        accounting_entry_lines: { findMany: jest.fn().mockResolvedValue([]) },
      };
      for (const name of [
        'fiscal_transmissions',
        'payroll_runs',
        'bank_reconciliations',
        'inventory_valuation_snapshots',
        'fiscal_obligations',
        'accounting_entries',
        'accounts_receivable',
        'accounts_payable',
        'products',
      ]) {
        prisma[name] = { count: jest.fn().mockResolvedValue(0) };
      }
      prisma.fiscal_periods = { count: jest.fn().mockResolvedValue(months) };
      return {
        prisma,
        service: new FiscalCloseService(prisma, { emit: jest.fn() } as any, {} as any, {} as any),
      };
    };
    const base = {
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      period_year: 2026,
      period_month: null,
      period_start: new Date('2026-01-01T00:00:00.000Z'),
      period_end: new Date('2026-12-31T00:00:00.000Z'),
    };

    const annual = counts(2);
    const annualChecks = await (annual.service as any).evaluateChecks({ ...base, close_type: 'annual' });
    const yearCheck = annualChecks.find((c: any) => c.check_key === 'year_months_closed');
    expect(yearCheck).toMatchObject({ blocking: true, status: 'failed' });
    expect(annual.prisma.fiscal_periods.count.mock.calls[0][0].where.status).toEqual({ not: 'closed' });

    const closedYear = counts(0);
    const okChecks = await (closedYear.service as any).evaluateChecks({ ...base, close_type: 'annual' });
    expect(okChecks.find((c: any) => c.check_key === 'year_months_closed').status).toBe('passed');

    const monthly = counts(2);
    const monthlyChecks = await (monthly.service as any).evaluateChecks({
      ...base,
      period_month: 5,
      close_type: 'monthly',
    });
    expect(monthlyChecks).toHaveLength(11);
    expect(monthlyChecks.some((c: any) => c.check_key === 'year_months_closed')).toBe(false);
    expect(monthly.prisma.fiscal_periods.count).not.toHaveBeenCalled();
  });
});

// T12 (verificador): correcciones B1 y B2 de C1.
describe('FiscalCloseService · C1 correcciones del verificador', () => {
  const context = {
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
  } as any;
  const REASON = 'Ajuste de una factura que llegó tarde';
  const base = {
    id: 10,
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    fiscal_period_id: 33,
    close_type: 'monthly',
    period_year: 2026,
    period_month: 5,
    period_start: new Date('2026-05-01T00:00:00.000Z'),
    period_end: new Date('2026-05-31T00:00:00.000Z'),
    checks: [],
  };

  const build = (row: any, txExtra: any = {}) => {
    const tx = {
      fiscal_periods: {
        findUnique: jest.fn().mockResolvedValue({ status: 'closed' }),
        count: jest.fn().mockResolvedValue(0),
      },
      fiscal_close_sessions: {
        update: jest.fn().mockResolvedValue({ ...row, status: 'reopened' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ ...row, status: 'closed' }),
      },
      ...txExtra,
    };
    const prisma = {
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(row) },
      fiscal_close_checks: {
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      $transaction: jest.fn((cb) => cb(tx)),
    };
    const lifecycle = {
      reopenPeriod: jest.fn(),
      assertCanReopen: jest.fn(),
      closePeriod: jest.fn(),
    };
    const audit = { logForResource: jest.fn() };
    const service = new FiscalCloseService(
      prisma as any,
      { emit: jest.fn() } as any,
      audit as any,
      lifecycle as any,
    );
    return { service, tx, lifecycle, prisma };
  };

  afterEach(() => jest.restoreAllMocks());

  it('B1: desde la consola de plataforma (super admin) la reapertura va con source superadmin', async () => {
    jest.spyOn(RequestContextService, 'isSuperAdmin').mockReturnValue(true);
    const { service, lifecycle } = build({ ...base, status: 'closed' });
    await service.reopen([context], 10, { reason: REASON } as any);
    expect(lifecycle.reopenPeriod).toHaveBeenCalledWith(
      33,
      expect.objectContaining({ source: 'superadmin', reason: REASON }),
    );
  });

  it('B1: fuera de plataforma sigue siendo fiscal_close (regla owner/admin)', async () => {
    jest.spyOn(RequestContextService, 'isSuperAdmin').mockReturnValue(false);
    const { service, lifecycle } = build({ ...base, status: 'closed' });
    await service.reopen([context], 10, { reason: REASON } as any);
    expect(lifecycle.reopenPeriod).toHaveBeenCalledWith(
      33,
      expect.objectContaining({ source: 'fiscal_close' }),
    );
  });

  it('B2: el control year_months_closed no se puede forzar', async () => {
    const { service, prisma } = build({ ...base, status: 'ready', close_type: 'annual' });
    prisma.fiscal_close_checks.findFirst.mockResolvedValue({
      id: 5,
      close_session_id: 10,
      check_key: 'year_months_closed',
      metadata: null,
    });
    const error: any = await service
      .overrideCheck([context], 10, 5, { reason: 'lo cierro igual' } as any)
      .catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify(error.getResponse())).toContain('FISCAL_CLOSE_CHECK_NOT_OVERRIDABLE');
    expect(prisma.fiscal_close_checks.update).not.toHaveBeenCalled();
  });

  it('B2: cerrar el año con un mes abierto se rechaza dentro de la transacción', async () => {
    const annual = {
      ...base,
      status: 'ready',
      close_type: 'annual',
      period_month: null,
      fiscal_period_id: null,
      period_start: new Date('2026-01-01T00:00:00.000Z'),
      period_end: new Date('2026-12-31T00:00:00.000Z'),
    };
    const { service, tx } = build(annual);
    tx.fiscal_periods.count.mockResolvedValue(2);
    jest.spyOn(service, 'runChecks').mockResolvedValue({ checks: [] } as any);
    const error: any = await service.close([context], 10).catch((e) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify(error.getResponse())).toContain('year_months_closed');
    expect(tx.fiscal_close_sessions.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it('B2: con todos los meses cerrados el año se cierra', async () => {
    const annual = {
      ...base,
      status: 'ready',
      close_type: 'annual',
      period_month: null,
      fiscal_period_id: null,
      period_start: new Date('2026-01-01T00:00:00.000Z'),
      period_end: new Date('2026-12-31T00:00:00.000Z'),
    };
    const { service, tx } = build(annual);
    jest.spyOn(service, 'runChecks').mockResolvedValue({ checks: [] } as any);
    const closed: any = await service.close([context], 10);
    expect(closed.status).toBe('closed');
    expect(tx.fiscal_periods.count).toHaveBeenCalled();
  });
});
