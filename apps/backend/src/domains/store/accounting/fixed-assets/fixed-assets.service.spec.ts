import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { AccountingEntryFailureService } from '../auto-entries/accounting-entry-failure.service';
import { AutoEntryService } from '../auto-entries/auto-entry.service';
import { DepreciationCalculatorService } from './depreciation-calculator.service';
import { FixedAssetsService } from './fixed-assets.service';

/** F1 · T1.4 (F1-R6, F1-R9, F1-R10) — activos fijos de la organización vistos desde la tienda. */
describe('FixedAssetsService — activos de la organización', () => {
  const own = {
    id: 1,
    store_id: 2,
    status: 'active',
    acquisition_cost: 100,
    accumulated_depreciation: 0,
  };
  const org = {
    id: 2,
    store_id: null,
    status: 'active',
    acquisition_cost: 100,
    accumulated_depreciation: 0,
  };

  const build = (rows: any[]) => {
    const prisma: any = {
      fixed_assets: {
        findMany: jest.fn().mockResolvedValue(rows),
        count: jest.fn().mockResolvedValue(rows.length),
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(rows.find((r) => r.id === where.id) ?? null),
        ),
        update: jest.fn().mockResolvedValue({}),
      },
      depreciation_entries: { findMany: jest.fn().mockResolvedValue([]) },
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
      withoutScope: () => prisma,
    };
    const emitter = { emit: jest.fn() };
    return {
      prisma,
      emitter,
      service: new FixedAssetsService(
        prisma,
        {} as any,
        emitter as any,
        { getFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
        { retryFailedSources: jest.fn().mockResolvedValue(0) } as any,
      ),
    };
  };
  const asStore = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      {
        organization_id: 1,
        store_id: 2,
        user_id: 9,
        app_type: 'STORE_ADMIN',
      } as any,
      fn,
    );
  const asOrg = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      {
        organization_id: 1,
        store_id: 2,
        user_id: 9,
        app_type: 'ORG_ADMIN',
      } as any,
      fn,
    );

  it('la lista rotula solo lo de la organización; lo de la tienda queda idéntico', async () => {
    const { service } = build([own, org]);
    const { data } = await asStore(() => service.findAll({} as any));
    expect(data[0]).toEqual(own);
    expect(data[1]).toMatchObject({
      owner_scope: 'organization',
      owner_label: 'De la organización',
    });
  });

  it('en una petición de organización no rotula nada', async () => {
    const { service } = build([own, org]);
    const { data } = await asOrg(() => service.findAll({} as any));
    expect(data).toEqual([own, org]);
  });

  it.each([
    ['update', (s: FixedAssetsService) => s.update(2, { name: 'x' } as any)],
    ['retire', (s: FixedAssetsService) => s.retire(2)],
    [
      'dispose',
      (s: FixedAssetsService) =>
        s.dispose(2, { disposal_date: '2026-01-01' } as any),
    ],
  ])(
    '%s sobre un activo de la organización → 403 sin escribir ni emitir',
    async (_n, run) => {
      const { service, prisma, emitter } = build([own, org]);
      const err: any = await asStore(() => run(service)).catch((e) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(403);
      expect(JSON.stringify(err.getResponse())).toContain(
        'es de la organización',
      );
      expect(prisma.fixed_assets.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    },
  );

  it('la depreciación mensual desde la tienda solo busca activos de la tienda', async () => {
    const { service, prisma } = build([]);
    await asStore(() =>
      service.runMonthlyDepreciation({ year: 2026, month: 5 } as any),
    );
    expect(prisma.fixed_assets.findMany.mock.calls[0][0].where).toMatchObject({
      store_id: 2,
    });
  });

  it('la depreciación mensual desde la organización no agrega filtro de tienda', async () => {
    const { service, prisma } = build([]);
    await asOrg(() =>
      service.runMonthlyDepreciation({ year: 2026, month: 5 } as any),
    );
    expect(
      prisma.fixed_assets.findMany.mock.calls[0][0].where,
    ).not.toHaveProperty('store_id');
  });

  /** F1 r2 P1-N1: crear desde la tienda y luego operar lo creado. */
  describe('creado desde la tienda (dos tiendas: 2 y la hermana 3)', () => {
    const sister = { ...own, id: 3, store_id: 3 };
    const dto = {
      name: 'Horno',
      acquisition_date: '2026-01-01',
      acquisition_cost: 1200,
      salvage_value: 0,
      useful_life_months: 12,
      depreciation_method: 'straight_line',
    };
    // StorePrismaService deja ver a la tienda 2 solo lo suyo y lo de la organización.
    const buildScoped = (extra: any[] = []) => {
      const rows: any[] = [
        { ...org },
        { ...sister },
        ...extra.map((r) => ({ ...r })),
      ];
      const visible = (r: any) => r.store_id === null || r.store_id === 2;
      // F1 r4 P1-1: the depreciation only advances rows still `active`.
      const tx = {
        $executeRaw: jest.fn().mockResolvedValue(1),
        fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
        fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
        depreciation_entries: {
          create: jest.fn(({ data }: any) => Promise.resolve({ id: 500, ...data })),
        },
        fixed_assets: {
          updateMany: jest.fn(({ where, data }: any) => {
            const row = rows.find(
              (r) => r.id === where.id && r.status === where.status,
            );
            if (!row) return Promise.resolve({ count: 0 });
            Object.assign(row, data);
            return Promise.resolve({ count: 1 });
          }),
        },
      };
      const prisma: any = {
        fixed_assets: {
          findFirst: jest.fn(({ where }: any) =>
            Promise.resolve(
              rows.find((r) => r.id === where.id && visible(r)) ?? null,
            ),
          ),
          findMany: jest.fn(({ where }: any) =>
            Promise.resolve(
              rows.filter(
                (r) =>
                  visible(r) &&
                  r.status === where.status &&
                  (where.store_id === undefined ||
                    r.store_id === where.store_id),
              ),
            ),
          ),
          create: jest.fn(({ data }: any) => {
            const row = {
              id: 10,
              status: 'active',
              accumulated_depreciation: 0,
              ...data,
            };
            rows.push(row);
            return Promise.resolve(row);
          }),
          update: jest.fn(({ where, data }: any) => {
            const row = rows.find((r) => r.id === where.id);
            Object.assign(row, data);
            return Promise.resolve({ ...row });
          }),
        },
        fixed_asset_categories: { findFirst: jest.fn() },
        fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
        depreciation_entries: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
        },
        $transaction: jest.fn((fn: any) => fn(tx)),
        withoutScope: () => ({
          stores: { findMany: jest.fn().mockResolvedValue([{ id: 2 }, { id: 3 }]) },
          depreciation_entries: { findMany: jest.fn().mockResolvedValue([]) },
        }),
      };
      const calculator = { calculateMonthlyAmount: jest.fn(() => 100) };
      const emitter = { emit: jest.fn() };
      return {
        prisma,
        tx,
        emitter,
        service: new FixedAssetsService(
          prisma,
          calculator as any,
          emitter as any,
          {
            getFiscalScope: jest.fn().mockResolvedValue('STORE'),
            findFiscalAccountingEntityId: jest.fn(async ({ store_id }: any) => store_id * 10),
          } as any,
          { retryFailedSources: jest.fn().mockResolvedValue(0) } as any,
        ),
      };
    };

    it('crear sin store_id guarda la tienda del contexto, no la del cliente', async () => {
      const { service, prisma } = buildScoped();
      await asStore(() => service.create(dto as any));
      await asStore(() => service.create({ ...dto, store_id: 3 } as any));
      expect(prisma.fixed_assets.create.mock.calls[0][0].data.store_id).toBe(2);
      expect(prisma.fixed_assets.create.mock.calls[1][0].data.store_id).toBe(2);
    });

    it('desde la organización se respeta el store_id del DTO o queda de la organización', async () => {
      const { service, prisma } = buildScoped();
      await asOrg(() => service.create({ ...dto, store_id: 3 } as any));
      await asOrg(() => service.create(dto as any));
      expect(prisma.fixed_assets.create.mock.calls[0][0].data.store_id).toBe(3);
      expect(
        prisma.fixed_assets.create.mock.calls[1][0].data.store_id,
      ).toBeNull();
    });

    it.each([
      ['update', (s: FixedAssetsService) => s.update(10, { name: 'x' } as any)],
      ['retire', (s: FixedAssetsService) => s.retire(10)],
      [
        'dispose',
        (s: FixedAssetsService) =>
          s.dispose(10, { disposal_date: '2026-06-01' } as any),
      ],
    ])('%s sobre lo recién creado por la tienda → escribe', async (_n, run) => {
      const { service, prisma } = buildScoped();
      await asStore(() => service.create(dto as any));
      await asStore(() => run(service));
      expect(prisma.fixed_assets.update).toHaveBeenCalledTimes(1);
      expect(prisma.fixed_assets.update.mock.calls[0][0].where).toEqual({
        id: 10,
      });
    });

    it('correr la depreciación desde la tienda deprecia lo recién creado y nada más', async () => {
      const { service, tx, emitter } = buildScoped();
      await asStore(() => service.create(dto as any));
      const result: any = await asStore(() =>
        service.runMonthlyDepreciation({ year: 2026, month: 5 } as any),
      );
      expect(tx.fixed_assets.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.fixed_assets.updateMany.mock.calls[0][0].where).toEqual({
        id: 10,
        status: 'active',
        accumulated_depreciation: 0,
      });
      expect(emitter.emit).toHaveBeenCalledWith(
        'depreciation.posted',
        expect.objectContaining({ asset_id: 10, store_id: 2 }),
      );
      expect(JSON.stringify(result)).toContain('"asset_id":10');
    });

    it('la tienda sigue sin poder editar lo de la organización (403)', async () => {
      const { service, prisma } = buildScoped();
      const err: any = await asStore(() =>
        service.update(2, { name: 'x' } as any),
      ).catch((e) => e);
      expect(err.getStatus()).toBe(403);
      expect(prisma.fixed_assets.update).not.toHaveBeenCalled();
    });

    it('la tienda no alcanza lo de la tienda hermana (404, sin escribir)', async () => {
      const { service, prisma } = buildScoped();
      const err: any = await asStore(() =>
        service.update(3, { name: 'x' } as any),
      ).catch((e) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(404);
      expect(prisma.fixed_assets.update).not.toHaveBeenCalled();
    });

    /**
     * F1-Q3 = A (DT-89): la migración 20270126100000 asigna a la tienda lo que
     * el historial permite atribuir; lo demás queda `store_id null`, de solo
     * lectura desde la tienda y operable desde la organización.
     */
    describe('registros viejos (F1-Q3 = A)', () => {
      const attributed = { ...own, id: 20, store_id: 2 };
      const legacy = { ...org, id: 21 };
      const writes: Array<[string, (s: FixedAssetsService, id: number) => Promise<unknown>]> = [
        ['update', (s, id) => s.update(id, { name: 'x' } as any)],
        ['retire', (s, id) => s.retire(id)],
        ['dispose', (s, id) => s.dispose(id, { disposal_date: '2026-06-01' } as any)],
      ];

      it.each(writes)(
        'con evidencia (asignado a la tienda): la tienda hace %s',
        async (_n, run) => {
          const { service, prisma } = buildScoped([attributed]);
          await asStore(() => run(service, 20));
          expect(prisma.fixed_assets.update).toHaveBeenCalledTimes(1);
          expect(prisma.fixed_assets.update.mock.calls[0][0].where).toEqual({ id: 20 });
        },
      );

      it('con evidencia: la depreciación de la tienda lo incluye', async () => {
        const { service, tx } = buildScoped([attributed]);
        await asStore(() =>
          service.runMonthlyDepreciation({ year: 2026, month: 5 } as any),
        );
        expect(tx.fixed_assets.updateMany.mock.calls.map((c: any) => c[0].where)).toEqual([
          { id: 20, status: 'active', accumulated_depreciation: 0 },
        ]);
      });

      it.each(writes)(
        'sin evidencia: %s desde la tienda → 403 claro, sin escribir ni emitir',
        async (_n, run) => {
          const { service, prisma, emitter } = buildScoped([legacy]);
          const err: any = await asStore(() => run(service, 21)).catch((e) => e);
          expect(err).toBeInstanceOf(VendixHttpException);
          expect(err.getStatus()).toBe(403);
          expect(JSON.stringify(err.getResponse())).toContain(
            'Este activo fijo es de la organización. Solo se puede consultar desde la tienda.',
          );
          expect(prisma.fixed_assets.update).not.toHaveBeenCalled();
          expect(emitter.emit).not.toHaveBeenCalled();
        },
      );

      it.each(writes)(
        'sin evidencia: la organización hace %s',
        async (_n, run) => {
          const { service, prisma } = buildScoped([legacy]);
          await asOrg(() => run(service, 21));
          expect(prisma.fixed_assets.update).toHaveBeenCalledTimes(1);
          expect(prisma.fixed_assets.update.mock.calls[0][0].where).toEqual({ id: 21 });
        },
      );

      it('sin evidencia: la depreciación de la tienda no lo toca; la de la organización sí', async () => {
        const fromStore = buildScoped([legacy]);
        await asStore(() =>
          fromStore.service.runMonthlyDepreciation({ year: 2026, month: 5 } as any),
        );
        expect(fromStore.tx.fixed_assets.updateMany).not.toHaveBeenCalled();

        const fromOrg = buildScoped([legacy]);
        await asOrg(() =>
          fromOrg.service.runMonthlyDepreciation({ year: 2026, month: 5 } as any),
        );
        expect(
          fromOrg.tx.fixed_assets.updateMany.mock.calls.map((c: any) => c[0].where),
        ).toContainEqual({ id: 21, status: 'active', accumulated_depreciation: 0 });
        expect(fromOrg.emitter.emit).toHaveBeenCalledWith(
          'depreciation.posted',
          expect.objectContaining({ asset_id: 21, store_id: null }),
        );
      });

      /** F1 r3 P2-N1: la tienda no cambia el dueño por PATCH. */
      it.each([[3], [null]])(
        'PATCH desde la tienda con store_id %p no cambia el dueño',
        async (store_id) => {
          const { service, prisma } = buildScoped([attributed]);
          await asStore(() => service.update(20, { name: 'x', store_id } as any));
          const data = prisma.fixed_assets.update.mock.calls[0][0].data;
          expect(data).not.toHaveProperty('store_id');
          expect(data.name).toBe('x');
        },
      );

      it('PATCH desde la organización sí asigna el store_id', async () => {
        const { service, prisma } = buildScoped([legacy]);
        await asOrg(() => service.update(21, { store_id: 2 } as any));
        expect(prisma.fixed_assets.update.mock.calls[0][0].data.store_id).toBe(2);
      });

      /** F1 r4 P1-1: un activo dado de baja o enajenado deja de depreciarse. */
      it.each(writes.filter(([n]) => n !== 'update'))(
        'sin evidencia: la organización hace %s y el activo deja de depreciarse',
        async (_n, run) => {
          const { service, prisma, tx, emitter } = buildScoped([legacy]);
          await asOrg(() => run(service, 21));
          expect(prisma.fixed_assets.update.mock.calls[0][0].data.status).toMatch(
            /^(retired|disposed)$/,
          );

          const result: any = await asOrg(() =>
            service.runMonthlyDepreciation({ year: 2026, month: 7 } as any),
          );
          expect(
            tx.fixed_assets.updateMany.mock.calls.map((c: any) => c[0].where.id),
          ).not.toContain(21);
          expect(tx.depreciation_entries.create).not.toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({ fixed_asset_id: 21 }),
            }),
          );
          expect(emitter.emit).not.toHaveBeenCalledWith(
            'depreciation.posted',
            expect.objectContaining({ asset_id: 21 }),
          );
          expect(JSON.stringify(result.details)).not.toContain('"asset_id":21');
        },
      );

      it('si la baja llega después de leer el activo, la depreciación no lo avanza ni emite', async () => {
        const { service, prisma, tx, emitter } = buildScoped([
          { ...legacy, status: 'disposed' },
        ]);
        // Lectura vieja: el activo todavía figuraba activo.
        prisma.fixed_assets.findMany.mockResolvedValueOnce([{ ...legacy }]);
        const result: any = await asOrg(() =>
          service.runMonthlyDepreciation({ year: 2026, month: 7 } as any),
        );
        expect(tx.fixed_assets.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 21, status: 'active', accumulated_depreciation: 0 } }),
        );
        expect(tx.depreciation_entries.create).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(result.assets_processed).toBe(0);
      });
    });
  });
});

/**
 * FQ6 · RQ6.5 (C-09, C-21): one depreciation entry per asset AND month,
 * repeating a month never duplicates, a closed period is rejected before any
 * write, and the disposal entry is dated on `disposal_date`.
 */
describe('FixedAssetsService.runMonthlyDepreciation · FQ6', () => {
  const ctx = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_owner: false,
    is_super_admin: false,
  };

  // In-memory asset and depreciation rows: the service really accumulates.
  const build = (closed_period: { name: string } | null = null) => {
    const asset = {
      id: 5,
      asset_number: 'AF-0005',
      organization_id: 1,
      store_id: 2,
      status: 'active',
      acquisition_cost: 12000,
      salvage_value: 0,
      useful_life_months: 12,
      depreciation_method: 'straight_line',
      accumulated_depreciation: 0,
      depreciation_start_date: new Date('2027-01-01T00:00:00.000Z'),
    };
    const rows: any[] = [];
    const tx: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      depreciation_entries: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: 100 + rows.length, ...data };
          rows.push(row);
          return row;
        }),
      },
      fixed_assets: {
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (
            asset.status !== where.status ||
            asset.accumulated_depreciation !== where.accumulated_depreciation
          ) {
            return { count: 0 };
          }
          asset.accumulated_depreciation = Number(data.accumulated_depreciation);
          if (data.status) asset.status = data.status;
          return { count: 1 };
        }),
      },
    };
    const saved = jest.fn(async (_query: any) => rows.map(({ id }) => ({ id })));
    const prisma: any = {
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue(closed_period) },
      fixed_assets: {
        findMany: jest.fn(async () =>
          asset.status === 'active' ? [{ ...asset }] : [],
        ),
        findFirst: jest.fn(async () => ({ ...asset })),
      },
      depreciation_entries: {
        findFirst: jest.fn(async ({ where }: any) =>
          rows.find(
            (r) =>
              r.fixed_asset_id === where.fixed_asset_id &&
              r.period_date.getTime() === where.period_date.getTime(),
          ) ?? null,
        ),
      },
      $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
      withoutScope: () => ({
        stores: { findMany: jest.fn() },
        depreciation_entries: { findMany: saved },
      }),
    };
    const failures = { retryFailedSources: jest.fn().mockResolvedValue(0) };
    const events = { emit: jest.fn() };
    const service = new FixedAssetsService(
      prisma,
      new DepreciationCalculatorService(),
      events as any,
      {
        getFiscalScope: jest.fn().mockResolvedValue('STORE'),
        findFiscalAccountingEntityId: jest.fn().mockResolvedValue(20),
      } as any,
      failures as any,
    );
    const run = (month: number) =>
      RequestContextService.run(ctx, () =>
        service.runMonthlyDepreciation({ year: 2027, month } as any),
      );
    return { service, prisma, asset, events, failures, saved, rows, tx, run };
  };

  it('three months → three depreciation rows and three events, each with its own key', async () => {
    const { events, rows, run } = build();

    await run(1);
    await run(2);
    await run(3);

    expect(rows).toHaveLength(3);
    const emitted = events.emit.mock.calls.filter(([name]) => name === 'depreciation.posted');
    expect(emitted.map(([, payload]) => payload.depreciation_entry_id)).toEqual([100, 101, 102]);
    expect(emitted.map(([, payload]) => payload.amount)).toEqual([1000, 1000, 1000]);
  });

  /** QUI-1401: the cents left by the rounding are not a whole installment. */
  it('the last installment is only what is left, and the asset ends at its salvage value', async () => {
    const { asset, events, rows, run } = build();
    Object.assign(asset, { acquisition_cost: 1000, useful_life_months: 3 });

    for (const month of [1, 2, 3, 4, 5]) await run(month);

    const emitted = events.emit.mock.calls.filter(([name]) => name === 'depreciation.posted');
    expect(emitted.map(([, payload]) => payload.amount)).toEqual([333.33, 333.33, 333.33, 0.01]);
    expect(Number(rows[3].book_value)).toBe(0);
    expect(asset).toMatchObject({ accumulated_depreciation: 1000, status: 'fully_depreciated' });
  });

  it('another run that registers a different month meanwhile is not overwritten', async () => {
    const { prisma, asset, events, rows, run } = build();
    prisma.depreciation_entries.findFirst.mockImplementationOnce(async () => {
      asset.accumulated_depreciation = 1000;
      return null;
    });

    const result = await run(2);

    expect(result.assets_processed).toBe(1);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].accumulated_total)).toBe(2000);
    expect(asset.accumulated_depreciation).toBe(2000);
    expect(events.emit).toHaveBeenCalledTimes(1);
  });

  /** QUI-1401: the close may land after the check at the start of the run. */
  it('a month closed while waiting for the lock of the year moves nothing and says so', async () => {
    const { tx, asset, rows, events, run } = build();
    tx.$executeRaw.mockImplementationOnce(async () => {
      tx.fiscal_periods.findFirst.mockResolvedValue({ id: 1 });
      return 1;
    });

    await expect(run(1)).rejects.toMatchObject({
      message: expect.stringMatching(/El mes 01\/2027 está cerrado o en cierre\. No se depreció ningún activo/),
    });
    expect(rows).toHaveLength(0);
    expect(asset.accumulated_depreciation).toBe(0);
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('a close in the middle of the run keeps what was done, with its entry, and stops the rest', async () => {
    const { prisma, tx, asset, rows, events, run } = build();
    prisma.fixed_assets.findMany.mockResolvedValueOnce([{ ...asset }, { ...asset, id: 6 }]);
    tx.fiscal_periods.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 1 });

    await expect(run(1)).rejects.toMatchObject({
      message: expect.stringContaining('Se depreció 1 activo antes del cierre; los demás no cambiaron.'),
    });
    expect(rows.map((r) => r.fixed_asset_id)).toEqual([5]);
    expect(events.emit).toHaveBeenCalledTimes(1);
  });

  it('a year with its annual close moves nothing and does not invite to reopen', async () => {
    const { tx, rows, run } = build();
    tx.fiscal_close_sessions.findFirst.mockResolvedValue({ id: 1, period_year: 2027 });

    const error: any = await run(1).catch((e) => e);
    expect(error.message).toContain('El año 2027 ya tiene cierre anual');
    expect(error.message).not.toContain('Reabre');
    expect(rows).toHaveLength(0);
  });

  it('repeating a month does not duplicate the row nor the entry event', async () => {
    const { events, rows, run } = build();

    await run(1);
    const second = await run(1);

    expect(rows).toHaveLength(1);
    expect(second.assets_processed).toBe(0);
    expect(events.emit.mock.calls.filter(([name]) => name === 'depreciation.posted')).toHaveLength(1);
  });

  /** QUI-1401: a close right after the save rejects the entry; the row exists. */
  it('repeating a month sends its rejected entries back, also when the asset is fully depreciated', async () => {
    const { asset, events, failures, saved, rows, run } = build();
    asset.useful_life_months = 1;
    await run(1);
    expect(asset.status).toBe('fully_depreciated');
    failures.retryFailedSources.mockResolvedValue(1);

    const second = await run(1);

    expect(second).toMatchObject({ assets_processed: 0, entries_retried: 1 });
    expect(failures.retryFailedSources).toHaveBeenLastCalledWith(
      1, 'depreciation.period', [100], 'http:contabilidad/depreciar',
    );
    // Only this store, whatever the status of the asset.
    expect(saved.mock.calls[1][0].where).toEqual({
      period_date: new Date(2027, 0, 1),
      fixed_asset: { organization_id: 1, store_id: 2 },
    });
    expect(rows).toHaveLength(1);
    expect(events.emit).toHaveBeenCalledTimes(1);
  });

  it('a disposed asset gets back the entry a close rejected, once: its disposal debits that month too', async () => {
    const { service, prisma, asset, events, failures, saved, rows, run } = build();
    await run(1);
    await run(2);

    // January was posted; the close rejected February (row 101).
    const failure = { id: 7, source_id: 101, resolved_at: null as Date | null };
    const add = jest.fn();
    const queue = new AccountingEntryFailureService(
      {
        withoutScope: () => ({
          accounting_entry_failures: {
            findMany: async ({ where }: any) =>
              where.source_id.in.includes(failure.source_id) && !failure.resolved_at
                ? [{ id: failure.id }]
                : [],
          },
        }),
      } as any,
      { add } as any,
    );
    failures.retryFailedSources.mockImplementation((...args: any[]) =>
      (queue.retryFailedSources as any)(...args),
    );
    saved.mockImplementation(async ({ where }: any) =>
      rows
        .filter(
          (r) =>
            r.period_date.getTime() === where.period_date.getTime() &&
            where.fixed_asset.status?.not !== asset.status,
        )
        .map(({ id }) => ({ id })),
    );

    prisma.fixed_assets.update = jest.fn(async ({ data }: any) => Object.assign(asset, data));
    await RequestContextService.run(ctx, () =>
      service.dispose(5, { disposal_date: '2027-03-10' } as any),
    );
    expect(events.emit).toHaveBeenLastCalledWith(
      'disposal.fixed_asset',
      expect.objectContaining({ accumulated_depreciation: 2000, disposal_amount: 0 }),
    );

    // Still closed: nothing goes back.
    prisma.fiscal_periods.findFirst.mockResolvedValueOnce({ name: 'Febrero 2027', status: 'closed' });
    await expect(run(2)).rejects.toBeInstanceOf(VendixHttpException);
    expect(add).not.toHaveBeenCalled();

    // Reopened: only the rejected month returns, and the asset does not move.
    await expect(run(1)).resolves.toMatchObject({ entries_retried: 0 });
    await expect(run(2)).resolves.toMatchObject({ assets_processed: 0, entries_retried: 1 });
    failure.resolved_at = new Date();
    await expect(run(2)).resolves.toMatchObject({ entries_retried: 0 });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][1]).toMatchObject({ failure_id: 7 });
    expect(rows).toHaveLength(2);
    expect(asset.accumulated_depreciation).toBe(2000);
  });

  it('if the queue is down, the depreciation still runs', async () => {
    const { failures, rows, run } = build();
    failures.retryFailedSources.mockRejectedValue(new Error('redis'));
    await expect(run(1)).resolves.toMatchObject({ assets_processed: 1, entries_retried: 0 });
    expect(rows).toHaveLength(1);
  });

  it('a period being closed is rejected too, before any write', async () => {
    const { prisma, tx, events, run } = build({ name: 'Enero 2027', status: 'closing' } as any);

    await expect(run(1)).rejects.toMatchObject({
      message: expect.stringContaining('El periodo Enero 2027 está en cierre: no se puede depreciar 01/2027.'),
    });
    expect(prisma.fiscal_periods.findFirst.mock.calls[0][0].where.status).toEqual({
      in: ['closing', 'closed'],
    });
    expect(tx.depreciation_entries.create).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('a closed period is rejected with a message and nothing is written', async () => {
    const { tx, events, run } = build({ name: 'Enero 2027' });

    await expect(run(1)).rejects.toMatchObject({
      message: expect.stringContaining('El periodo Enero 2027 está cerrado: no se puede depreciar 01/2027.'),
    });
    expect(tx.depreciation_entries.create).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });
});

describe('AutoEntryService depreciation and disposal keys · FQ6', () => {
  const build = () => {
    const service = Object.create(AutoEntryService.prototype);
    // C5: the handlers read the asset's category accounts; no category ⇒ mapping.
    service.prisma = {
      withoutScope: () => ({
        fixed_assets: { findFirst: jest.fn().mockResolvedValue(null) },
        // H2: the disposal reads the asset's posted depreciation ledger.
        depreciation_entries: { findMany: jest.fn().mockResolvedValue([]) },
        accounting_entry_lines: { findMany: jest.fn().mockResolvedValue([]) },
      }),
    };
    service.resolveAccountLine = jest.fn(async (_org: number, key: string, description: string, debit: number, credit: number) => ({
      account_code: key,
      description,
      debit_amount: debit,
      credit_amount: credit,
    }));
    service.createAutoEntry = jest.fn(async (data: any) => data);
    return service as AutoEntryService & { createAutoEntry: jest.Mock };
  };

  it('each month is keyed by its depreciation row, so months 2 and 3 are not skipped as duplicates', async () => {
    const service = build();
    for (const [id, month] of [[100, 0], [101, 1], [102, 2]]) {
      await service.onDepreciationPosted({
        asset_id: 5,
        asset_number: 'AF-0005',
        depreciation_entry_id: id,
        organization_id: 1,
        store_id: 2,
        amount: 1000,
        period_date: new Date(Date.UTC(2027, month, 1)),
      });
    }

    const keys = service.createAutoEntry.mock.calls.map(([d]: any) => `${d.source_type}#${d.source_id}`);
    expect(keys).toEqual(['depreciation.period#100', 'depreciation.period#101', 'depreciation.period#102']);
  });

  it('without the row id it keeps the legacy key of existing entries (DT-30)', async () => {
    const service = build();
    await service.onDepreciationPosted({
      asset_id: 5,
      asset_number: 'AF-0005',
      organization_id: 1,
      amount: 1000,
      period_date: new Date(Date.UTC(2027, 0, 1)),
    });

    expect(service.createAutoEntry.mock.calls[0][0]).toEqual(
      expect.objectContaining({ source_type: 'depreciation.monthly', source_id: 5 }),
    );
  });

  it('the disposal entry is dated on disposal_date', async () => {
    const service = build();
    const disposal_date = new Date('2027-02-14T00:00:00.000Z');
    await service.onFixedAssetDisposed({
      asset_id: 5,
      asset_number: 'AF-0005',
      organization_id: 1,
      acquisition_cost: 12000,
      accumulated_depreciation: 3000,
      disposal_amount: 0,
      book_value: 9000,
      gain_loss: -9000,
      disposal_date,
    });

    expect(service.createAutoEntry.mock.calls[0][0]).toEqual(
      expect.objectContaining({ source_type: 'disposal.fixed_asset', entry_date: disposal_date }),
    );
  });
});
