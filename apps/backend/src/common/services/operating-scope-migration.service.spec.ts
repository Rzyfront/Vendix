import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  OPERATING_SCOPE_TX_LIMITS,
  OperatingScopeMigrationService,
} from './operating-scope-migration.service';

/**
 * QUI-1269. Historia: como administrador de una organización, en Configuración
 * › Modo operativo, quiero que el cambio termine y confirme el resultado, o me
 * diga qué lo impide.
 */
describe('OperatingScopeMigrationService.applyChange (QUI-1269)', () => {
  const REASON = 'cierre de la bodega central';

  const build = (overrides: {
    scope: 'STORE' | 'ORGANIZATION';
    fiscalScope?: 'STORE' | 'ORGANIZATION';
    openPos?: Array<{ id: number }>;
    stores?: Array<{ id: number }>;
  }) => {
    const stores = overrides.stores ?? [{ id: 1 }, { id: 2 }];
    const tx: any = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      $queryRawUnsafe: jest.fn().mockResolvedValue([
        {
          id: 7,
          operating_scope: overrides.scope,
          is_partner: false,
          account_type: 'MULTI_STORE_ORG',
          is_platform: false,
        },
      ]),
      $queryRaw: jest.fn().mockResolvedValue([]),
      stores: { findMany: jest.fn().mockResolvedValue(stores) },
      purchase_orders: {
        findMany: jest.fn(async ({ where }: any) =>
          where.location.is_central_warehouse ? (overrides.openPos ?? []) : [],
        ),
      },
      stock_reservations: { count: jest.fn().mockResolvedValue(0) },
      accounting_entities: {
        findMany: jest
          .fn()
          .mockResolvedValue(stores.map((s) => ({ store_id: s.id }))),
        findFirst: jest.fn().mockResolvedValue({ id: 1 }),
      },
      accounting_entries: {
        updateMany: jest.fn().mockResolvedValue({ count: 3 }),
      },
      organizations: { update: jest.fn().mockResolvedValue({}) },
      operating_scope_audit_log: {
        create: jest
          .fn()
          .mockResolvedValue({ id: 55, changed_at: new Date(0) }),
      },
    };
    const globalPrisma = {
      $transaction: jest.fn((cb: any, _options?: unknown) => cb(tx)),
    };
    const scope = { invalidateScopeCache: jest.fn() };
    const audit = { log: jest.fn() };
    const locations = {
      ensureCentralWarehouse: jest.fn(),
      deactivateCentralWarehouse: jest.fn(),
    };
    const service = new OperatingScopeMigrationService(
      globalPrisma as any,
      scope as any,
      {
        getFiscalScope: jest
          .fn()
          .mockResolvedValue(overrides.fiscalScope ?? 'STORE'),
      } as any,
      audit as any,
      locations as any,
    );
    return { service, tx, globalPrisma, scope, audit, locations };
  };

  it.each([
    ['ORGANIZATION', 'STORE'],
    ['STORE', 'ORGANIZATION'],
  ] as const)(
    '%s → %s: una sola transacción con límite explícito, auditoría y caché',
    async (from, to) => {
      const ctx = build({ scope: from });

      const result = await ctx.service.applyChange(7, to, 10);

      expect(result).toEqual(
        expect.objectContaining({
          previous_scope: from,
          new_scope: to,
          audit_log_id: 55,
        }),
      );
      expect(ctx.globalPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(ctx.globalPrisma.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        {
          maxWait: OPERATING_SCOPE_TX_LIMITS.maxWait,
          timeout: OPERATING_SCOPE_TX_LIMITS.timeout,
        },
      );
      expect(ctx.tx.operating_scope_audit_log.create).toHaveBeenCalledTimes(1);
      expect(ctx.scope.invalidateScopeCache).toHaveBeenCalledWith(7);
      expect(ctx.audit.log).toHaveBeenCalledTimes(1);
    },
  );

  it('el límite supera los 5 s por defecto y, con la última consulta en curso, cabe en los 60 s del proxy', () => {
    const { maxWait, timeout, statementTimeout, lockTimeout } =
      OPERATING_SCOPE_TX_LIMITS;
    expect(timeout).toBeGreaterThan(5_000);
    expect(maxWait + timeout + statementTimeout).toBeLessThan(60_000);
    expect(lockTimeout).toBeLessThan(statementTimeout);
  });

  it('fija los límites de PostgreSQL antes de bloquear la organización', async () => {
    const ctx = build({ scope: 'STORE' });

    await ctx.service.applyChange(7, 'ORGANIZATION', 10);

    const limits = ctx.tx.$executeRawUnsafe.mock;
    expect(limits.calls.map(([sql]: [string]) => sql)).toEqual([
      "SET LOCAL lock_timeout = '5000ms'",
      "SET LOCAL statement_timeout = '10000ms'",
    ]);
    const lock = ctx.tx.$queryRawUnsafe.mock;
    expect(lock.calls[0][0]).toContain('FOR UPDATE');
    expect(Math.max(...limits.invocationCallOrder)).toBeLessThan(
      lock.invocationCallOrder[0],
    );
  });

  it('los asientos solo disponen del tiempo que le queda a la transacción', async () => {
    const ctx = build({ scope: 'ORGANIZATION' });
    let now = 1_000_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    // Las validaciones previas gastan 12 s.
    ctx.tx.stock_reservations.count.mockImplementation(async () => {
      now += 12_000;
      return 0;
    });

    try {
      await ctx.service.applyChange(7, 'STORE', 10);
    } finally {
      clock.mockRestore();
    }

    const limits = ctx.tx.$executeRawUnsafe.mock;
    expect(limits.calls.slice(2).map(([sql]: [string]) => sql)).toEqual([
      "SET LOCAL statement_timeout = '26000ms'",
      "SET LOCAL statement_timeout = '10000ms'",
    ]);
    const [update] =
      ctx.tx.accounting_entries.updateMany.mock.invocationCallOrder;
    expect(limits.invocationCallOrder[2]).toBeLessThan(update);
    expect(limits.invocationCallOrder[3]).toBeGreaterThan(update);
  });

  it.each([
    ['55P03', 'P2010'],
    ['57014', 'P2039'],
  ])(
    'si PostgreSQL corta por límite (%s) responde SYS_BUSY_001 y no da el cambio por hecho',
    async (originalCode, code) => {
      const ctx = build({ scope: 'ORGANIZATION' });
      ctx.tx.accounting_entries.updateMany.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('canceling statement', {
          code,
          clientVersion: 'test',
          meta: { driverAdapterError: { cause: { originalCode } } },
        }),
      );

      await expect(
        ctx.service.applyChange(7, 'STORE', 10),
      ).rejects.toMatchObject({ errorCode: 'SYS_BUSY_001', status: 503 });
      expect(ctx.tx.organizations.update).not.toHaveBeenCalled();
      expect(ctx.scope.invalidateScopeCache).not.toHaveBeenCalled();
      expect(ctx.audit.log).not.toHaveBeenCalled();
    },
  );

  it('otro error de la base no se disfraza de sistema ocupado', async () => {
    const ctx = build({ scope: 'ORGANIZATION' });
    const error = new Prisma.PrismaClientKnownRequestError('check violation', {
      code: 'P2039',
      clientVersion: 'test',
      meta: { driverAdapterError: { cause: { originalCode: '23514' } } },
    });
    ctx.tx.accounting_entries.updateMany.mockRejectedValue(error);

    await expect(ctx.service.applyChange(7, 'STORE', 10)).rejects.toBe(error);
  });

  it('a Por tienda: no toca asientos de periodos fiscales cerrados', async () => {
    const ctx = build({ scope: 'ORGANIZATION' });

    await ctx.service.applyChange(7, 'STORE', 10);

    expect(ctx.tx.accounting_entries.updateMany).toHaveBeenCalledWith({
      where: {
        organization_id: 7,
        store_id: null,
        is_historical_consolidated: false,
        fiscal_period: { status: { not: 'closed' } },
      },
      data: { is_historical_consolidated: true },
    });
  });

  it('con bloqueos responde 409 con la lista y no escribe nada', async () => {
    const ctx = build({ scope: 'ORGANIZATION', openPos: [{ id: 1 }] });

    const error = await ctx.service
      .applyChange(7, 'STORE', 10)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual(
      expect.objectContaining({
        blockers: [expect.objectContaining({ code: 'OPEN_POS_TO_CENTRAL' })],
      }),
    );
    expect(ctx.tx.accounting_entries.updateMany).not.toHaveBeenCalled();
    expect(ctx.tx.organizations.update).not.toHaveBeenCalled();
    expect(ctx.tx.operating_scope_audit_log.create).not.toHaveBeenCalled();
  });

  it('los bloqueos operativos se siguen pudiendo forzar con razón', async () => {
    const ctx = build({ scope: 'ORGANIZATION', openPos: [{ id: 1 }] });

    await expect(
      ctx.service.applyChange(7, 'STORE', 10, REASON, true),
    ).resolves.toEqual(expect.objectContaining({ forced: true }));
  });

  it('el modo fiscal consolidado no se puede forzar: 409 con el bloqueo', async () => {
    const ctx = build({ scope: 'ORGANIZATION', fiscalScope: 'ORGANIZATION' });

    const error = await ctx.service
      .applyChange(7, 'STORE', 10, REASON, true)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual(
      expect.objectContaining({
        blockers: [
          expect.objectContaining({
            code: 'OPERATING_SCOPE_FISCAL_COMBINATION_INVALID',
          }),
        ],
      }),
    );
    expect(ctx.tx.organizations.update).not.toHaveBeenCalled();
  });

  it('reintentar un cambio ya aplicado no lo repite', async () => {
    const ctx = build({ scope: 'STORE' });

    await ctx.service.applyChange(7, 'STORE', 10);

    expect(ctx.tx.organizations.update).not.toHaveBeenCalled();
    expect(ctx.tx.operating_scope_audit_log.create).not.toHaveBeenCalled();
    expect(ctx.audit.log).not.toHaveBeenCalled();
  });
});
