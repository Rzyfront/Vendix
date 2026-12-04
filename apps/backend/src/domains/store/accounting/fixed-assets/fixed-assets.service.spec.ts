import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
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
    };
    const emitter = { emit: jest.fn() };
    return {
      prisma,
      emitter,
      service: new FixedAssetsService(prisma, {} as any, emitter as any),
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
});
