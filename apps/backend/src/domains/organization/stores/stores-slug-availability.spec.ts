import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestContextService } from '@common/context/request-context.service';
import { StoresController } from './stores.controller';
import { StoresService } from './stores.service';

/**
 * QUI-1003 — `GET /organization/stores/slug-availability` responde si un slug
 * está disponible (para Editar Tienda). Al crear, el slug se deriva del nombre
 * y el del DTO se ignora (decisión 25A de Rafael, 3-dic).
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

  /**
   * Decisión 25A de Rafael (3-dic): al CREAR, el slug se deriva siempre del
   * nombre con `slugify` (translitera tildes y ñ) y el `slug` del DTO se
   * ignora. Así la app móvil en producción sigue igual: sin tildes perdidas ni
   * 400 por mayúsculas. El slug sólo se cambia después, al editar.
   */
  describe('create · el slug se deriva del nombre (decisión 25A)', () => {
    const dto = { name: 'Droguería San José', store_type: 'physical' } as any;

    async function createdSlug(input: Record<string, unknown>) {
      await expect(service.create(input as any)).rejects.toThrow(
        'stop-after-bootstrap',
      );
      return bootstrap.createStoreWithDefaultLocation.mock.calls[0][0]
        .store_data.slug;
    }

    it('ignora el slug del DTO y lo deriva del nombre con tildes transliteradas', async () => {
      await expect(
        createdSlug({ ...dto, slug: 'droguera-san-jos' }),
      ).resolves.toBe('drogueria-san-jose');
    });

    it('la ñ se translitera: «Doña Juana» queda dona-juana', async () => {
      await expect(
        createdSlug({ name: 'Doña Juana', store_type: 'physical', slug: 'doa-juana' }),
      ).resolves.toBe('dona-juana');
    });

    it('un slug del DTO con mayúsculas o «_» no da 400: se ignora', async () => {
      await expect(
        createdSlug({ ...dto, slug: 'Mi_Tienda' }),
      ).resolves.toBe('drogueria-san-jose');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('sin slug en el DTO, también se deriva del nombre', async () => {
      await expect(createdSlug(dto)).resolves.toBe('drogueria-san-jose');
    });

    it('el slug derivado ya en uso: 409 y no se crea nada', async () => {
      prisma.stores.findFirst.mockResolvedValue({ id: 9 });

      await expect(
        service.create({ ...dto, slug: 'libre-1' }),
      ).rejects.toMatchObject({ status: 409 });
      expect(prisma.stores.findFirst).toHaveBeenCalledWith({
        where: { slug: 'drogueria-san-jose' },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });
});

/**
 * Nest registra las rutas en el orden en que se declaran los métodos. Si
 * `GET :id` (con `ParseIntPipe`) quedara antes, capturaría
 * `/organization/stores/slug-availability` y respondería 400.
 */
describe('StoresController · orden de rutas GET (QUI-1003)', () => {
  it('GET slug-availability se declara antes de GET :id', () => {
    const proto = StoresController.prototype as unknown as Record<
      string,
      unknown
    >;
    const getPaths = Object.getOwnPropertyNames(proto)
      .map((name) => proto[name])
      .filter(
        (fn): fn is object =>
          typeof fn === 'function' &&
          Reflect.getMetadata(METHOD_METADATA, fn) === RequestMethod.GET,
      )
      .map((fn) => Reflect.getMetadata(PATH_METADATA, fn) as string);

    expect(getPaths).toContain('slug-availability');
    expect(getPaths).toContain(':id');
    expect(getPaths.indexOf('slug-availability')).toBeLessThan(
      getPaths.indexOf(':id'),
    );
  });
});
