import { DepreciationMonthlyJob } from './depreciation-monthly.job';

/** Books open: STORE fiscal scope, no closed period nor annual close. */
const openBooks = () => ({
  stores: { findMany: jest.fn().mockResolvedValue([{ id: 2 }, { id: 3 }]) },
});
const openBooksTx = () => ({
  $executeRaw: jest.fn().mockResolvedValue(1),
  fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
  fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
});
const fiscalScope = () =>
  ({
    getFiscalScope: jest.fn().mockResolvedValue('STORE'),
    findFiscalAccountingEntityId: jest.fn().mockResolvedValue(null),
  }) as any;
const notices = () => ({ createAndBroadcast: jest.fn().mockResolvedValue({ id: 1 }) }) as any;

/**
 * F1-Q3 = A (DT-89): los activos viejos sin evidencia quedan `store_id null`
 * (solo lectura desde la tienda). Su depreciación no se detiene: el job
 * mensual recorre todos los activos activos, sin filtro de tienda.
 */
describe('DepreciationMonthlyJob — activos sin tienda', () => {
  it('deprecia un activo store_id null y emite el asiento con store_id null', async () => {
    const asset = {
      id: 21,
      asset_number: 'A-21',
      organization_id: 1,
      store_id: null,
      status: 'active',
      acquisition_cost: 1200,
      salvage_value: 0,
      accumulated_depreciation: 0,
      useful_life_months: 12,
      depreciation_method: 'straight_line',
    };
    const tx = {
      ...openBooksTx(),
      depreciation_entries: { create: jest.fn().mockResolvedValue({ id: 77 }) },
      fixed_assets: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma: any = {
      ...openBooks(),
      fixed_assets: { findMany: jest.fn().mockResolvedValue([asset]) },
      depreciation_entries: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((fn: any) => fn(tx)),
    };
    const emitter = { emit: jest.fn() };

    await new DepreciationMonthlyJob(
      prisma,
      emitter as any,
      fiscalScope(),
      notices(),
    ).handleMonthlyDepreciation();

    expect(prisma.fixed_assets.findMany.mock.calls[0][0].where).not.toHaveProperty(
      'store_id',
    );
    expect(tx.fixed_assets.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 21, status: 'active', accumulated_depreciation: 0 } }),
    );
    expect(emitter.emit).toHaveBeenCalledWith(
      'depreciation.posted',
      // FQ6 · C-09: the depreciation row is the per-asset-and-month key.
      expect.objectContaining({
        asset_id: 21,
        store_id: null,
        amount: 100,
        depreciation_entry_id: 77,
      }),
    );
  });

  /** F1 r4 P1-1: dado de baja o enajenado, deja de depreciarse. */
  it('solo busca activos activos: uno dado de baja o enajenado no entra', async () => {
    const prisma: any = {
      ...openBooks(),
      fixed_assets: { findMany: jest.fn().mockResolvedValue([]) },
      depreciation_entries: { findFirst: jest.fn() },
      $transaction: jest.fn(),
    };
    await new DepreciationMonthlyJob(
      prisma,
      { emit: jest.fn() } as any,
      fiscalScope(),
      notices(),
    ).handleMonthlyDepreciation();
    expect(prisma.fixed_assets.findMany.mock.calls[0][0].where.status).toBe('active');
  });

  it('si la baja o la enajenación llega después de leerlo, no crea depreciación ni asiento', async () => {
    const asset = {
      id: 22,
      asset_number: 'A-22',
      organization_id: 1,
      store_id: null,
      status: 'active',
      acquisition_cost: 1200,
      salvage_value: 0,
      accumulated_depreciation: 0,
      useful_life_months: 12,
      depreciation_method: 'straight_line',
    };
    // En la base ya está `disposed`: el update condicionado no encuentra fila.
    const tx = {
      ...openBooksTx(),
      depreciation_entries: { create: jest.fn() },
      fixed_assets: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const prisma: any = {
      ...openBooks(),
      fixed_assets: {
        findMany: jest.fn().mockResolvedValue([asset]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      depreciation_entries: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((fn: any) => fn(tx)),
    };
    const emitter = { emit: jest.fn() };

    await new DepreciationMonthlyJob(
      prisma,
      emitter as any,
      fiscalScope(),
      notices(),
    ).handleMonthlyDepreciation();

    expect(tx.fixed_assets.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 22, status: 'active', accumulated_depreciation: 0 } }),
    );
    expect(tx.depreciation_entries.create).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });
});

/** QUI-1401: a closed month receives nothing and the accountant is told. */
describe('DepreciationMonthlyJob · mes cerrado (QUI-1401)', () => {
  // Runs on 1 September 2026: it depreciates August 2026.
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 8, 1, 6, 0, 0));
  });
  afterEach(() => jest.useRealTimers());

  type Period = { entity: number | null; organization_id: number; status: string };
  const ENTITY_BY_STORE: Record<number, number> = { 2: 20, 3: 30 };

  const build = (options: {
    periods?: Period[];
    annual_close?: { entity: number }[];
    scope?: 'STORE' | 'ORGANIZATION';
    assets?: { id: number; store_id: number | null }[];
    stores?: number[];
  }) => {
    const periods = options.periods ?? [];
    const assets = (options.assets ?? [{ id: 5, store_id: 2 }]).map((a) => ({
      asset_number: `FA-${a.id}`,
      name: `Horno ${a.id}`,
      organization_id: 1,
      status: 'active',
      acquisition_cost: 1200,
      salvage_value: 0,
      accumulated_depreciation: 0,
      useful_life_months: 12,
      depreciation_method: 'straight_line',
      ...a,
    }));
    const rows: any[] = [];
    const bell: any[] = [];
    const matches = (where: any, p: Period) =>
      p.organization_id === where.organization_id &&
      where.status.in.includes(p.status) &&
      (!where.OR || where.OR.some((o: any) => o.accounting_entity_id === p.entity));
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      fiscal_periods: {
        findFirst: jest.fn(async ({ where }: any) => periods.find((p) => matches(where, p)) ?? null),
      },
      fiscal_close_sessions: {
        findFirst: jest.fn(
          async ({ where }: any) =>
            (options.annual_close ?? []).find(
              (c) => where.accounting_entity_id === c.entity && where.period_year === 2026,
            ) ?? null,
        ),
      },
      fixed_assets: {
        updateMany: jest.fn(async ({ where, data }: any) => {
          const asset = assets.find((a) => a.id === where.id)!;
          if (asset.accumulated_depreciation !== where.accumulated_depreciation) {
            return { count: 0 };
          }
          asset.accumulated_depreciation = Number(data.accumulated_depreciation);
          return { count: 1 };
        }),
      },
      depreciation_entries: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: 100 + rows.length, ...data };
          rows.push(row);
          return row;
        }),
      },
    };
    const prisma: any = {
      fixed_assets: {
        findMany: jest.fn(async () => assets.map((a) => ({ ...a }))),
        findFirst: jest.fn(async ({ where }: any) => {
          const asset = assets.find((a) => a.id === where.id);
          return asset ? { ...asset } : null;
        }),
      },
      depreciation_entries: {
        findFirst: jest.fn(
          async ({ where }: any) =>
            rows.find(
              (r) =>
                r.fixed_asset_id === where.fixed_asset_id &&
                r.period_date.getTime() === where.period_date.getTime(),
            ) ?? null,
        ),
      },
      stores: {
        findMany: jest
          .fn()
          .mockResolvedValue((options.stores ?? [2, 3]).map((id) => ({ id, organization_id: 1 }))),
      },
      notifications: {
        findFirst: jest.fn(
          async ({ where }: any) => bell.find((n) => n.store_id === where.store_id) ?? null,
        ),
      },
      $transaction: jest.fn((fn: any) => fn(tx)),
    };
    const emitter = { emit: jest.fn() };
    const scope = options.scope ?? 'STORE';
    const fiscal = {
      getFiscalScope: jest.fn().mockResolvedValue(scope),
      findFiscalAccountingEntityId: jest.fn(async ({ store_id }: any) =>
        scope === 'ORGANIZATION' ? 10 : (ENTITY_BY_STORE[store_id] ?? null),
      ),
    };
    const notifications = {
      createAndBroadcast: jest.fn(async (store_id: number, ...rest: any[]) => {
        bell.push({ store_id, rest });
        return { id: bell.length };
      }),
    };
    const job = new DepreciationMonthlyJob(
      prisma,
      emitter as any,
      fiscal as any,
      notifications as any,
    );
    const wait = jest.spyOn(job as any, 'wait').mockResolvedValue(undefined);
    return { job, wait, prisma, periods, assets, rows, tx, emitter, notifications };
  };

  it.each(['closed', 'closing'])(
    'mes %s: no crea registro ni asiento, no mueve el activo y avisa cuál y de qué mes',
    async (status) => {
      const t = build({ periods: [{ entity: 20, organization_id: 1, status }] });
      await t.job.handleMonthlyDepreciation();

      expect(t.tx.fixed_assets.updateMany).not.toHaveBeenCalled();
      expect(t.rows).toHaveLength(0);
      expect(t.assets[0].accumulated_depreciation).toBe(0);
      expect(t.emitter.emit).not.toHaveBeenCalled();

      expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
      const [store_id, type, title, body, data] =
        t.notifications.createAndBroadcast.mock.calls[0] as any[];
      expect([store_id, type]).toEqual([2, 'weekly_report']);
      expect(title).toBe('Depreciación de agosto de 2026 pendiente');
      // The bell cuts the text at two lines: the asset goes first.
      expect(body).toMatch(/^FA-5 Horno 5\. Quedó sin depreciar porque agosto de 2026 está cerrado/);
      expect(body).toContain('antes de depreciar septiembre, que se registra solo el 1 de octubre');
      expect(data).toMatchObject({
        flow_variant: 'depreciation_pending_closed_month',
        period: '2026-08',
        route: '/admin/accounting/fixed-assets',
      });
      // The rule is read on the first UTC day of the month.
      expect((t.tx.fiscal_periods.findFirst as jest.Mock).mock.calls[0][0].where).toMatchObject({
        start_date: { lte: new Date('2026-08-01T00:00:00.000Z') },
        end_date: { gte: new Date('2026-08-01T00:00:00.000Z') },
      });
    },
  );

  it('con muchos activos pendientes, el aviso los nombra todos y empieza por ellos', async () => {
    const assets = Array.from({ length: 45 }, (_, i) => ({ id: i + 1, store_id: 2 }));
    const t = build({ periods: [{ entity: 20, organization_id: 1, status: 'closed' }], assets });
    await t.job.handleMonthlyDepreciation();
    const body = (t.notifications.createAndBroadcast.mock.calls[0] as any[])[3];
    expect(body).toMatch(/^45 activos: FA-1 Horno 1, FA-2 Horno 2, /);
    expect(body).toContain('FA-45 Horno 45. Quedaron sin depreciar');
  });

  it('mes abierto: registra igual que hoy y no avisa', async () => {
    const t = build({ periods: [{ entity: 20, organization_id: 1, status: 'open' }] });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows).toHaveLength(1);
    expect(t.assets[0].accumulated_depreciation).toBe(100);
    expect(t.emitter.emit).toHaveBeenCalledTimes(1);
    expect(t.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('reabierto el mes, corre y queda una sola vez aunque se repita', async () => {
    const t = build({ periods: [{ entity: 20, organization_id: 1, status: 'closed' }] });
    await t.job.handleMonthlyDepreciation();
    await t.job.handleMonthlyDepreciation();
    expect(t.rows).toHaveLength(0);
    expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);

    t.periods[0].status = 'open';
    await t.job.handleMonthlyDepreciation();
    await t.job.handleMonthlyDepreciation();
    expect(t.rows).toHaveLength(1);
    expect(t.assets[0].accumulated_depreciation).toBe(100);
    expect(t.emitter.emit).toHaveBeenCalledTimes(1);
  });

  it('un activo ya depreciado antes del cierre no figura como pendiente', async () => {
    const t = build({});
    await t.job.handleMonthlyDepreciation();
    t.periods.push({ entity: 20, organization_id: 1, status: 'closed' });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows).toHaveLength(1);
    expect(t.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('el cierre de una tienda, o de otra organización, no frena a las demás', async () => {
    const t = build({
      periods: [
        { entity: 20, organization_id: 1, status: 'closed' },
        { entity: null, organization_id: 9, status: 'closed' },
      ],
      assets: [
        { id: 5, store_id: 2 },
        { id: 6, store_id: 3 },
      ],
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows.map((r) => r.fixed_asset_id)).toEqual([6]);
    expect(t.notifications.createAndBroadcast.mock.calls.map((c) => c[0])).toEqual([2]);
  });

  it('contabilidad de toda la organización: el cierre frena los activos de todas sus tiendas', async () => {
    const t = build({
      scope: 'ORGANIZATION',
      periods: [{ entity: 10, organization_id: 1, status: 'closed' }],
      assets: [
        { id: 5, store_id: 2 },
        { id: 6, store_id: 3 },
      ],
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows).toHaveLength(0);
    expect(t.notifications.createAndBroadcast.mock.calls.map((c) => c[0])).toEqual([2, 3]);
  });

  it('un activo de la organización con varias tiendas no se frena porque una cierre el mes', async () => {
    const t = build({
      // Store 2 closed, and so did the former consolidated accounting (10).
      periods: [
        { entity: 20, organization_id: 1, status: 'closed' },
        { entity: 10, organization_id: 1, status: 'closed' },
      ],
      assets: [{ id: 7, store_id: null }],
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows.map((r) => r.fixed_asset_id)).toEqual([7]);
    expect(t.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('un activo de la organización con varias tiendas espera cuando todas cerraron el mes', async () => {
    const t = build({
      periods: [
        { entity: 20, organization_id: 1, status: 'closed' },
        { entity: 30, organization_id: 1, status: 'closed' },
      ],
      assets: [{ id: 7, store_id: null }],
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(t.rows).toHaveLength(0);
    expect(t.assets[0].accumulated_depreciation).toBe(0);
    expect(t.emitter.emit).not.toHaveBeenCalled();
    expect(t.notifications.createAndBroadcast.mock.calls.map((c) => c[0])).toEqual([2, 3]);
  });

  it('una tienda sin contabilidad no cuenta como cerrada', async () => {
    const t = build({
      periods: [{ entity: 20, organization_id: 1, status: 'closed' }],
      assets: [{ id: 7, store_id: null }],
      stores: [2, 4],
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows.map((r) => r.fixed_asset_id)).toEqual([7]);
  });

  it('un activo de la organización con una sola tienda sigue el cierre de esa tienda', async () => {
    const t = build({
      periods: [{ entity: 20, organization_id: 1, status: 'closed' }],
      assets: [{ id: 7, store_id: null }],
      stores: [2],
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows).toHaveLength(0);
  });

  it('contabilidad de la organización: su activo espera el mes cerrado y se avisa a las tiendas', async () => {
    const t = build({
      scope: 'ORGANIZATION',
      periods: [{ entity: 10, organization_id: 1, status: 'closed' }],
      assets: [{ id: 7, store_id: null }],
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows).toHaveLength(0);
    const calls = t.notifications.createAndBroadcast.mock.calls as any[];
    expect(calls.map((c) => c[0])).toEqual([2, 3]);
    expect(calls[0][3]).toContain('FA-7 Horno 7 (de la organización)');
    expect(calls[0][3]).not.toContain('Si reabres el mes');
  });

  it('si el mes se cierra mientras espera el bloqueo del año, no escribe nada', async () => {
    const t = build({});
    t.tx.$executeRaw.mockImplementationOnce(async () => {
      t.periods.push({ entity: 20, organization_id: 1, status: 'closed' });
      return 1;
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(t.rows).toHaveLength(0);
    expect(t.assets[0].accumulated_depreciation).toBe(0);
    expect(t.emitter.emit).not.toHaveBeenCalled();
    expect(t.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('si una corrida manual registra otro mes a la vez, el activo suma los dos', async () => {
    const t = build({});
    // After the job read the asset, the accountant registers July.
    t.prisma.depreciation_entries.findFirst.mockImplementationOnce(async () => {
      t.assets[0].accumulated_depreciation = 100;
      return null;
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows).toHaveLength(1);
    expect(Number(t.rows[0].accumulated_total)).toBe(200);
    expect(t.assets[0].accumulated_depreciation).toBe(200);
    expect(t.emitter.emit).toHaveBeenCalledTimes(1);
  });

  it('año con cierre anual: no registra y no invita a reabrir el mes', async () => {
    const t = build({ annual_close: [{ entity: 20 }] });
    await t.job.handleMonthlyDepreciation();
    expect(t.rows).toHaveLength(0);
    const body = (t.notifications.createAndBroadcast.mock.calls[0] as any[])[3];
    expect(body).toContain('El año 2026 ya tiene cierre anual');
    expect(body).not.toContain('Si reabres el mes');
  });

  it('si el aviso falla al guardarse, se reintenta y sale una sola vez', async () => {
    const t = build({ periods: [{ entity: 20, organization_id: 1, status: 'closed' }] });
    t.notifications.createAndBroadcast.mockRejectedValueOnce(new Error('db'));
    await t.job.handleMonthlyDepreciation();
    const calls = t.notifications.createAndBroadcast.mock.calls as any[];
    expect(calls).toHaveLength(2);
    // Without `rethrow` the service hides the failure and nothing is retried.
    expect(calls[0][5]).toMatchObject({ rethrow: true });
    expect(t.wait).toHaveBeenCalledTimes(1);
  });

  it('si el aviso de una tienda falla siempre, las demás lo reciben', async () => {
    const t = build({
      scope: 'ORGANIZATION',
      periods: [{ entity: 10, organization_id: 1, status: 'closed' }],
      assets: [
        { id: 5, store_id: 2 },
        { id: 6, store_id: 3 },
      ],
    });
    t.prisma.notifications.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.store_id === 2) throw new Error('db');
      return null;
    });
    await t.job.handleMonthlyDepreciation();
    expect(t.notifications.createAndBroadcast.mock.calls.map((c) => c[0])).toEqual([3]);
  });
});
