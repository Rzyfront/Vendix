import { BadRequestException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FiscalCloseService } from './fiscal-close.service';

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
      fiscal_periods: { update: jest.fn() },
    };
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
    expect(tx.fiscal_periods.update).not.toHaveBeenCalled();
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
        update: jest
          .fn()
          .mockResolvedValueOnce(readySession) // runChecks persistence
          .mockResolvedValueOnce(closedSession), // close transition
      },
      fiscal_periods: { update: jest.fn() },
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
    expect(tx.fiscal_periods.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 33 },
        data: expect.objectContaining({ status: 'closed' }),
      }),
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
        update: jest
          .fn()
          .mockResolvedValueOnce(readySession)
          .mockResolvedValueOnce(closedSession),
      },
      fiscal_periods: { update: jest.fn() },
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
