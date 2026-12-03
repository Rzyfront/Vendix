import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '@common/errors';
import { SettingsService } from './settings.service';

/**
 * QUI-1003 — editar el slug desde Configuración → General de la tienda.
 *
 * El formulario General guarda por `PATCH /store/settings` (sección `general`).
 * El slug se escribe en `stores.slug` (no en el JSON de settings), con formato
 * y unicidad por organización validados antes de guardar, y sin tocar dominios.
 */
describe('SettingsService.updateSettings · general.slug (QUI-1003)', () => {
  const STORE_ID = 7;
  const ORG_ID = 3;

  let prisma: any;
  let scopeless: any;
  let service: SettingsService;

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: 15 } as any);

    scopeless = { stores: { findFirst: jest.fn().mockResolvedValue(null) } };
    prisma = {
      withoutScope: jest.fn(() => scopeless),
      stores: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ slug: 'tienda-vieja', organization_id: ORG_ID }),
        update: jest.fn().mockResolvedValue({}),
      },
      store_settings: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ store_id: STORE_ID, settings: {} }),
        upsert: jest.fn().mockImplementation(({ update }: any) => ({
          store_id: STORE_ID,
          settings: update?.settings ?? {},
        })),
      },
      default_templates: { findFirst: jest.fn() },
      domain_settings: {
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        create: jest.fn(),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
    };

    service = new SettingsService(
      prisma,
      {} as any, // organizationPrisma
      {} as any, // globalPrisma
      {} as any, // s3Service
      {} as any, // s3PathHelper
      { logUpdate: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any, // migrator
      {} as any, // fiscalScope
      {} as any, // sessionsService
      { invalidateStore: jest.fn() } as any, // pwaCache
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('guarda el slug nuevo en stores.slug y no lo copia al JSON de settings', async () => {
    await service.updateSettings({
      general: { slug: 'tienda-nueva', timezone: 'America/Bogota' },
    });

    expect(scopeless.stores.findFirst).toHaveBeenCalledWith({
      where: {
        organization_id: ORG_ID,
        slug: 'tienda-nueva',
        id: { not: STORE_ID },
      },
      select: { id: true },
    });
    expect(prisma.stores.update).toHaveBeenCalledWith({
      where: { id: STORE_ID },
      data: { slug: 'tienda-nueva' },
    });
    const saved = prisma.store_settings.upsert.mock.calls[0][0].update.settings;
    expect(saved.general.slug).toBeUndefined();
  });

  it('slug en uso en la organización: error claro y no se guarda nada', async () => {
    scopeless.stores.findFirst.mockResolvedValue({ id: 9 });

    await expect(
      service.updateSettings({ general: { slug: 'tienda-sur' } }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.STORE_SLUG_TAKEN.code });

    expect(prisma.stores.update).not.toHaveBeenCalled();
    expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
  });

  it('formato inválido: se rechaza sin consultar ni guardar', async () => {
    await expect(
      service.updateSettings({ general: { slug: 'Tienda Sur' } }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.STORE_SLUG_INVALID.code });

    expect(scopeless.stores.findFirst).not.toHaveBeenCalled();
    expect(prisma.stores.update).not.toHaveBeenCalled();
    expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
  });

  it('carrera: un P2002 al escribir el slug se traduce a STORE_SLUG_TAKEN', async () => {
    prisma.stores.update.mockRejectedValue({ code: 'P2002' });

    await expect(
      service.updateSettings({ general: { slug: 'tienda-nueva' } }),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.STORE_SLUG_TAKEN.code });
    expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
  });

  it('el mismo slug de siempre (viaja en cada guardado) no consulta ni escribe', async () => {
    await service.updateSettings({ general: { slug: 'tienda-vieja' } });

    expect(scopeless.stores.findFirst).not.toHaveBeenCalled();
    expect(prisma.stores.update).not.toHaveBeenCalled();
  });

  it('cambiar el slug no toca ningún dominio', async () => {
    await service.updateSettings({ general: { slug: 'tienda-nueva' } });

    for (const fn of Object.values(prisma.domain_settings) as jest.Mock[]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});
