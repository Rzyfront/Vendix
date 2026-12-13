import { ErrorCodes } from '@common/errors';
import { StoresService } from './stores.service';

/**
 * QUI-1003 — editar el slug desde Organización → Tiendas → Editar.
 *
 * `update()` guardaba `slug` tal cual, sin validar formato ni unicidad: un slug
 * repetido reventaba como P2002 y uno inválido se guardaba. Cambiar el slug
 * tampoco debe tocar dominios.
 */
describe('Organization StoresService.update · slug (QUI-1003)', () => {
  const ORG_ID = 3;
  const STORE_ID = 7;

  let prisma: any;
  let service: StoresService;

  beforeEach(() => {
    prisma = {
      stores: {
        findUnique: jest.fn().mockResolvedValue({
          id: STORE_ID,
          organization_id: ORG_ID,
          slug: 'tienda-vieja',
        }),
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest
          .fn()
          .mockImplementation(({ data }: any) => ({ id: STORE_ID, ...data })),
      },
      store_settings: { findUnique: jest.fn(), upsert: jest.fn() },
      addresses: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
      domain_settings: {
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
    };
    // Por defecto la transacción usa los mismos mocks (lo que se escribe en
    // ella se ve en `prisma.*`); los tests de atomicidad usan un `tx` aparte.
    prisma.$transaction = jest.fn((fn: (tx: any) => unknown) => fn(prisma));

    service = new StoresService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { invalidateStore: jest.fn() } as any,
      {} as any,
    );
  });

  it('guarda el slug nuevo si no lo usa otra tienda de la organización', async () => {
    await service.update(STORE_ID, { slug: 'tienda-nueva' } as any);

    expect(prisma.stores.findFirst).toHaveBeenCalledWith({
      where: {
        organization_id: ORG_ID,
        slug: 'tienda-nueva',
        id: { not: STORE_ID },
      },
      select: { id: true },
    });
    expect(prisma.stores.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: STORE_ID },
        data: expect.objectContaining({ slug: 'tienda-nueva' }),
      }),
    );
  });

  it('slug en uso en la organización: error claro y no se actualiza nada', async () => {
    prisma.stores.findFirst.mockResolvedValue({ id: 9 });

    await expect(
      service.update(STORE_ID, {
        slug: 'tienda-sur',
        settings: { general: { timezone: 'America/Bogota' } },
      } as any),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.STORE_SLUG_TAKEN.code,
      status: 409,
    });

    expect(prisma.stores.update).not.toHaveBeenCalled();
    expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
  });

  it('formato inválido: se rechaza sin consultar ni actualizar', async () => {
    await expect(
      service.update(STORE_ID, { slug: 'Tienda Nueva' } as any),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.STORE_SLUG_INVALID.code });

    expect(prisma.stores.findFirst).not.toHaveBeenCalled();
    expect(prisma.stores.update).not.toHaveBeenCalled();
  });

  it('carrera: un P2002 al guardar se traduce a STORE_SLUG_TAKEN', async () => {
    prisma.stores.update.mockRejectedValue({ code: 'P2002' });

    await expect(
      service.update(STORE_ID, { slug: 'tienda-nueva' } as any),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.STORE_SLUG_TAKEN.code });
  });

  it('el mismo slug de siempre no se re-valida (el resto del guardado sigue)', async () => {
    await service.update(STORE_ID, {
      slug: 'tienda-vieja',
      name: 'Tienda Vieja',
    } as any);

    expect(prisma.stores.findFirst).not.toHaveBeenCalled();
    expect(prisma.stores.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.not.objectContaining({ slug: expect.anything() }),
      }),
    );
  });

  it('slug viejo fuera de formato y sin cambios: el resto del guardado pasa', async () => {
    prisma.stores.findUnique.mockResolvedValue({
      id: STORE_ID,
      organization_id: ORG_ID,
      slug: 'Tienda_Vieja',
    });

    await expect(
      service.update(STORE_ID, {
        slug: 'Tienda_Vieja',
        name: 'Tienda Renombrada',
      } as any),
    ).resolves.toBeDefined();

    expect(prisma.stores.findFirst).not.toHaveBeenCalled();
    expect(prisma.stores.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: 'Tienda Renombrada' }),
      }),
    );
    expect(prisma.stores.update.mock.calls[0][0].data.slug).toBeUndefined();
  });

  it('cambiar el slug no toca ningún dominio', async () => {
    await service.update(STORE_ID, { slug: 'tienda-nueva' } as any);

    for (const fn of Object.values(prisma.domain_settings) as jest.Mock[]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  /**
   * P2-2 de la revisión r3 — la configuración y la dirección se escribían
   * antes que `stores`: un 409 por carrera dejaba el guardado a medias.
   */
  describe('escritura atómica (r4)', () => {
    let tx: any;

    beforeEach(() => {
      tx = {
        stores: {
          findFirst: jest.fn().mockResolvedValue(null),
          update: jest
            .fn()
            .mockImplementation(({ data }: any) => ({ id: STORE_ID, ...data })),
        },
        store_settings: {
          findUnique: jest.fn().mockResolvedValue({ settings: {} }),
          upsert: jest.fn(),
        },
        addresses: {
          findFirst: jest.fn().mockResolvedValue(null),
          update: jest.fn(),
          create: jest.fn(),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
      };
      prisma.$transaction = jest.fn((fn: (t: any) => unknown) => fn(tx));
    });

    const payload = {
      slug: 'tienda-nueva',
      settings: { general: { timezone: 'America/Bogota' } },
      address: { address_line1: 'Calle 1', city: 'Bogotá' },
    } as any;

    it('configuración, dirección y tienda se escriben dentro de la misma transacción', async () => {
      await service.update(STORE_ID, payload);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.store_settings.upsert).toHaveBeenCalled();
      expect(tx.addresses.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            store_id: STORE_ID,
            organization_id: ORG_ID,
          }),
        }),
      );
      expect(tx.stores.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: STORE_ID },
          data: expect.objectContaining({ slug: 'tienda-nueva' }),
        }),
      );
      // Nada se escribe fuera de la transacción.
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
      expect(prisma.addresses.create).not.toHaveBeenCalled();
      expect(prisma.stores.update).not.toHaveBeenCalled();
    });

    it('QUI-1196: bloquea la fila de ajustes antes de leerla y mezclar (un aviso guardado en medio no se pierde)', async () => {
      await service.update(STORE_ID, payload);

      const [sql, id] = tx.$queryRaw.mock.calls[0];
      expect((sql as string[]).join('?')).toBe('SELECT 1 FROM store_settings WHERE store_id = ? FOR UPDATE');
      expect(id).toBe(STORE_ID);
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.store_settings.findUnique.mock.invocationCallOrder[0],
      );
    });

    it('el slug se vuelve a validar dentro de la transacción: si ya lo tomó otra tienda, 409 antes de escribir', async () => {
      tx.stores.findFirst.mockResolvedValue({ id: 9 });

      await expect(service.update(STORE_ID, payload)).rejects.toMatchObject({
        errorCode: ErrorCodes.STORE_SLUG_TAKEN.code,
        status: 409,
      });

      expect(tx.stores.findFirst).toHaveBeenCalledWith({
        where: {
          organization_id: ORG_ID,
          slug: 'tienda-nueva',
          id: { not: STORE_ID },
        },
        select: { id: true },
      });
      expect(tx.store_settings.upsert).not.toHaveBeenCalled();
      expect(tx.addresses.create).not.toHaveBeenCalled();
      expect(tx.stores.update).not.toHaveBeenCalled();
    });

    it('P2002 al escribir la tienda: 409 y la transacción falla (se revierte lo anterior)', async () => {
      tx.stores.update.mockRejectedValue({ code: 'P2002' });
      let rolledBack = false;
      prisma.$transaction = jest.fn(async (fn: (t: any) => unknown) => {
        try {
          return await fn(tx);
        } catch (error) {
          rolledBack = true;
          throw error;
        }
      });

      await expect(service.update(STORE_ID, payload)).rejects.toMatchObject({
        errorCode: ErrorCodes.STORE_SLUG_TAKEN.code,
      });
      expect(rolledBack).toBe(true);
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
      expect(prisma.addresses.create).not.toHaveBeenCalled();
    });
  });
});
