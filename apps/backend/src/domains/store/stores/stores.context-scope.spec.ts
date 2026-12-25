// Required: without it `plainToInstance` fails with
// «Reflect.getMetadata is not a function».
import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { createPrismaMock } from '../../../testing/prisma-mock';
import { StoresController } from './stores.controller';
import { StoresService } from './stores.service';
import { UpdateOwnStoreDto } from './dto';

/**
 * Multi-store security — `stores` is not store-scoped in StorePrismaService,
 * so `PATCH/GET store/stores/:id` filtered only by id: a user of store A could
 * read or edit store B (even of another organization) by passing its id, and
 * move it with `organization_id`.
 */
const STORE_A = 4;
const STORE_B = 9;
const asStoreA = <T>(fn: () => T) =>
  RequestContextService.runIsolated(
    { store_id: STORE_A, organization_id: 1, is_super_admin: false, is_owner: false },
    fn,
  );

function build() {
  const prisma = createPrismaMock({
    stores: ['findUnique', 'update', 'delete'],
    store_settings: ['findUnique', 'upsert'],
    domain_settings: ['findMany', 'update'],
    orders: ['count'],
    login_attempts: ['deleteMany'],
  });
  prisma.stores.findUnique.mockImplementation(async ({ where }: any) => ({
    id: where.id,
    logo_url: null,
  }));
  prisma.stores.update.mockImplementation(async ({ where, data }: any) => ({
    id: where.id,
    logo_url: null,
    ...data,
  }));
  const s3Service = { signUrl: jest.fn(async (key: string | null) => key) };
  const service = new StoresService(
    prisma as never,
    s3Service as never,
    {} as never,
    {} as never,
  );
  return { prisma, service };
}

describe('Store StoresService — only the store of the request context', () => {
  it('editing another store answers not found and writes nothing', async () => {
    const { prisma, service } = build();

    const error = await asStoreA(() =>
      service.update(STORE_B, { name: 'Hacked' }),
    ).catch((e) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.message).toBe('Store not found');
    expect(prisma.stores.findUnique).not.toHaveBeenCalled();
    expect(prisma.stores.update).not.toHaveBeenCalled();
    expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
  });

  it('reading, deleting or changing settings of another store answer not found', async () => {
    const { prisma, service } = build();

    for (const call of [
      () => service.findOne(STORE_B),
      () => service.remove(STORE_B),
      () => service.updateStoreSettings(STORE_B, { settings: {} }),
      () => service.getDashboard(STORE_B, {}),
    ]) {
      await expect(asStoreA(call)).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(prisma.stores.findUnique).not.toHaveBeenCalled();
    expect(prisma.stores.delete).not.toHaveBeenCalled();
    expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
  });

  it('without a store in the context nothing is reachable by id', async () => {
    const { service } = build();

    await expect(
      RequestContextService.runIsolated(
        { organization_id: 1, is_super_admin: false, is_owner: false },
        () => service.findOne(STORE_A),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('still edits its own store as today', async () => {
    const { prisma, service } = build();

    const updated = await asStoreA(() =>
      service.update(STORE_A, {
        name: 'Mi tienda',
        settings: { general: { name: 'Mi tienda' } },
      }),
    );

    expect(updated).toEqual(expect.objectContaining({ id: STORE_A, name: 'Mi tienda' }));
    expect(prisma.stores.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: STORE_A } }),
    );
    expect(prisma.store_settings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: STORE_A } }),
    );
  });
});

describe('Store StoresService — stats only count the context store', () => {
  it('store counts are pinned to the store of the request context', async () => {
    const prisma = createPrismaMock({
      stores: ['count'],
      orders: ['count', 'aggregate'],
      products: ['count'],
    });
    prisma.stores.count.mockResolvedValue(1);
    prisma.orders.count.mockResolvedValue(0);
    prisma.orders.aggregate.mockResolvedValue({ _sum: { grand_total: null } });
    prisma.products.count.mockResolvedValue(0);
    const service = new StoresService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await asStoreA(() => service.getGlobalDashboard());

    expect(prisma.stores.count).toHaveBeenCalled();
    for (const [args] of prisma.stores.count.mock.calls) {
      expect(args?.where?.id).toBe(STORE_A);
    }
  });
});

describe('StoresController — a foreign store is a real 404', () => {
  it('rethrows not found as HTTP 404, same as a missing id', async () => {
    const { service } = build();
    const controller = new StoresController(service, new ResponseService());

    const error = await asStoreA(() =>
      controller.update(STORE_B, { name: 'Hacked' }),
    ).catch((e) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.getStatus()).toBe(404);
    expect(error.message).toBe('Tienda no encontrada');
  });
});

describe('UpdateOwnStoreDto — organization_id cannot change from the store', () => {
  const GLOBAL_PIPE_OPTIONS = { whitelist: true, forbidNonWhitelisted: true };
  const validateBody = (payload: Record<string, unknown>) =>
    validate(
      plainToInstance(UpdateOwnStoreDto, payload, {
        enableImplicitConversion: true,
      }),
      GLOBAL_PIPE_OPTIONS,
    );

  it('rejects organization_id with whitelistValidation (400)', async () => {
    const errors = await validateBody({ organization_id: 2 });
    const error = errors.find((e) => e.property === 'organization_id');
    expect(Object.keys(error?.constraints ?? {})).toEqual([
      'whitelistValidation',
    ]);
  });

  it('still accepts the store columns and settings it saved before', async () => {
    const errors = await validateBody({
      name: 'Mi tienda',
      slug: 'mi-tienda',
      timezone: 'America/Bogota',
      is_active: true,
      settings: { currency_code: 'COP' },
    });
    expect(errors).toEqual([]);
  });
});

describe('Store StoresService — listing never spans the whole platform', () => {
  function buildList() {
    const prisma = createPrismaMock({ stores: ['findMany', 'count'] });
    prisma.stores.findMany.mockResolvedValue([]);
    prisma.stores.count.mockResolvedValue(0);
    const service = new StoresService(
      prisma as never,
      { signUrl: jest.fn(async (key: string | null) => key) } as never,
      {} as never,
      {} as never,
    );
    return { prisma, service };
  }
  const whereOf = (prisma: any) =>
    prisma.stores.findMany.mock.calls[0][0].where;

  it('without organization in the context lists only the context store', async () => {
    const { prisma, service } = buildList();

    await RequestContextService.runIsolated(
      { store_id: STORE_A, is_super_admin: false, is_owner: false },
      () => service.findAll({} as never),
    );

    expect(whereOf(prisma)).toEqual({ id: STORE_A });
    expect(prisma.stores.count).toHaveBeenCalledWith({
      where: { id: STORE_A },
    });
  });

  it('without organization nor store in the context lists nothing', async () => {
    const { prisma, service } = buildList();

    await RequestContextService.runIsolated(
      { is_super_admin: false, is_owner: false },
      () => service.findAll({} as never),
    );

    expect(whereOf(prisma)).toEqual({ id: 0 });
  });

  it('with organization in the context lists its stores as today', async () => {
    const { prisma, service } = buildList();

    await asStoreA(() => service.findAll({} as never));

    expect(whereOf(prisma)).toEqual({ organization_id: 1 });
  });

  it('the super admin keeps listing every store', async () => {
    const { prisma, service } = buildList();

    await RequestContextService.runIsolated(
      { is_super_admin: true, is_owner: false },
      () => service.findAll({} as never),
    );

    expect(whereOf(prisma)).toEqual({});
  });
});
