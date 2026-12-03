import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '@common/errors';
import { StoresService } from './stores.service';

/**
 * QUI-1003 r2 — el slug se verifica antes de guardarlo (decisión de Rafael,
 * 3-dic): `GET /organization/stores/slug-availability` responde si está
 * disponible y la creación usa (y vuelve a validar) el slug que pidió el modal.
 */
describe('Organization StoresService · disponibilidad del slug (QUI-1003 r2)', () => {
  const ORG_ID = 3;

  let prisma: any;
  let bootstrap: { createStoreWithDefaultLocation: jest.Mock };
  let service: StoresService;

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(ORG_ID);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: ORG_ID, user_id: 15 } as any);

    prisma = {
      stores: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn({})),
    };
    bootstrap = {
      createStoreWithDefaultLocation: jest
        .fn()
        .mockRejectedValue(new Error('stop-after-bootstrap')),
    };

    service = new StoresService(
      prisma,
      {} as any,
      {} as any,
      bootstrap as any,
      {} as any,
      {} as any,
      { invalidateStore: jest.fn() } as any,
      {} as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('checkSlugAvailability', () => {
    it('disponible: ninguna otra tienda de la organización lo usa', async () => {
      await expect(
        service.checkSlugAvailability('tienda-norte'),
      ).resolves.toEqual({ available: true });

      expect(prisma.stores.findFirst).toHaveBeenCalledWith({
        where: { organization_id: ORG_ID, slug: 'tienda-norte' },
        select: { id: true },
      });
    });

    it('ocupado: otra tienda de la organización ya lo usa', async () => {
      prisma.stores.findFirst.mockResolvedValue({ id: 9 });

      await expect(
        service.checkSlugAvailability('tienda-sur'),
      ).resolves.toEqual({ available: false, reason: 'taken' });
    });

    it.each(['Tienda Sur', 'tienda_sur', '-sur', 'a'])(
      'formato inválido %p: no disponible sin consultar la base',
      async (slug) => {
        await expect(service.checkSlugAvailability(slug)).resolves.toEqual({
          available: false,
          reason: 'invalid',
        });
        expect(prisma.stores.findFirst).not.toHaveBeenCalled();
      },
    );

    it('al editar, el slug propio de la tienda cuenta como disponible', async () => {
      prisma.stores.findFirst
        .mockResolvedValueOnce({ id: 7 }) // la tienda excluida es de la org
        .mockResolvedValueOnce(null);

      await expect(
        service.checkSlugAvailability('tienda-vieja', 7),
      ).resolves.toEqual({ available: true });

      expect(prisma.stores.findFirst).toHaveBeenLastCalledWith({
        where: {
          organization_id: ORG_ID,
          slug: 'tienda-vieja',
          id: { not: 7 },
        },
        select: { id: true },
      });
    });

    it('un exclude_store_id de otra organización se ignora', async () => {
      prisma.stores.findFirst
        .mockResolvedValueOnce(null) // no visible en el scope de la org
        .mockResolvedValueOnce({ id: 70 });

      await expect(
        service.checkSlugAvailability('ajena', 70),
      ).resolves.toEqual({ available: false, reason: 'taken' });

      expect(prisma.stores.findFirst).toHaveBeenLastCalledWith({
        where: { organization_id: ORG_ID, slug: 'ajena' },
        select: { id: true },
      });
    });
  });

  describe('create · usa el slug pedido', () => {
    const dto = { name: 'Tienda Sur', store_type: 'physical' } as any;

    it('crea la tienda con el slug verificado, no con uno derivado del nombre', async () => {
      await expect(
        service.create({ ...dto, slug: ' sur-centro ' }),
      ).rejects.toThrow('stop-after-bootstrap');

      const args = bootstrap.createStoreWithDefaultLocation.mock.calls[0][0];
      expect(args.store_data.slug).toBe('sur-centro');
    });

    it('slug en uso: 409 STORE_SLUG_TAKEN y no se crea nada', async () => {
      prisma.stores.findFirst.mockResolvedValue({ id: 9 });

      await expect(
        service.create({ ...dto, slug: 'tienda-sur' }),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.STORE_SLUG_TAKEN.code,
        status: 409,
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('slug con formato inválido: 400 STORE_SLUG_INVALID y no se crea nada', async () => {
      await expect(
        service.create({ ...dto, slug: 'Tienda Sur' }),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.STORE_SLUG_INVALID.code,
        status: 400,
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('sin slug, se sigue derivando del nombre', async () => {
      await expect(service.create(dto)).rejects.toThrow('stop-after-bootstrap');

      const args = bootstrap.createStoreWithDefaultLocation.mock.calls[0][0];
      expect(args.store_data.slug).toBe('tienda-sur');
    });
  });
});
