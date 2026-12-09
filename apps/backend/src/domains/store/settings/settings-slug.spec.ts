import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '@common/errors';
import { AuditResource } from '../../../common/audit/audit.service';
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
  let tx: any;
  let audit: { logUpdate: jest.Mock };
  let service: SettingsService;

  /** Contexto de la petición con los roles del usuario (por defecto, dueño). */
  function asRoles(roles: string[]) {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: 15, roles } as any);
  }

  beforeEach(() => {
    asRoles(['owner']);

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
      addresses: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    // r4 — con cambio de slug, el slug y el JSON se escriben en una
    // transacción. El `tx` comparte los mocks: lo escrito ahí se ve en
    // `prisma.*`, y la re-validación usa la misma consulta de unicidad.
    tx = {
      stores: {
        findFirst: scopeless.stores.findFirst,
        update: prisma.stores.update,
      },
      store_settings: prisma.store_settings,
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma.$transaction = jest.fn((fn: (t: any) => unknown) => fn(tx));

    audit = { logUpdate: jest.fn().mockResolvedValue(undefined) };

    service = new SettingsService(
      prisma,
      {} as any, // organizationPrisma
      {} as any, // globalPrisma
      { signUrl: jest.fn(async (url: unknown) => url) } as any, // s3Service
      {} as any, // s3PathHelper
      audit as any,
      {
        migrate: jest.fn((raw: unknown) => ({ migrated: raw, changed: false })),
      } as any, // migrator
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
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.STORE_SLUG_TAKEN.code,
      status: 409,
    });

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

  it('slug viejo fuera de formato y sin cambios: el resto de General se guarda', async () => {
    prisma.stores.findUnique.mockResolvedValue({
      slug: 'Tienda_Vieja',
      organization_id: ORG_ID,
    });

    await expect(
      service.updateSettings({
        general: { slug: 'Tienda_Vieja', timezone: 'America/Lima' },
      }),
    ).resolves.toBeDefined();

    expect(scopeless.stores.findFirst).not.toHaveBeenCalled();
    for (const [args] of prisma.stores.update.mock.calls) {
      expect(args.data.slug).toBeUndefined();
    }
    const saved = prisma.store_settings.upsert.mock.calls[0][0].update.settings;
    expect(saved.general.timezone).toBe('America/Lima');
  });

  it('cambiar el slug no toca ningún dominio', async () => {
    await service.updateSettings({ general: { slug: 'tienda-nueva' } });

    for (const fn of Object.values(prisma.domain_settings) as jest.Mock[]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('una guarda posterior que rechaza el guardado (403) no deja el slug escrito', async () => {
    // Un administrador puede cambiar el slug, pero no el overbooking por
    // defecto (sólo el dueño o quien tenga ese permiso): el mismo guardado se
    // rechaza con 403 después de validar el slug.
    asRoles(['admin']);

    const error = await service
      .updateSettings({
        general: { slug: 'tienda-nueva' },
        hospitality: { default_overbooking_allowance: 2 },
      } as any)
      .catch((e) => e);

    expect(error).toMatchObject({
      errorCode: ErrorCodes.LODGING_UNIT_TYPE_OVERBOOKING_001.code,
    });
    expect(scopeless.stores.findFirst).toHaveBeenCalled();
    expect(prisma.stores.update).not.toHaveBeenCalled();
    expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
  });

  /**
   * P2.3 de la revisión r2 — `store:settings:update` también lo tienen
   * `manager` y `Preventista`. El slug es la identidad con la que se entra a
   * la tienda, así que, como el Panel Principal, sólo lo cambian el dueño o un
   * administrador.
   */
  describe('quién puede cambiar el slug', () => {
    it('un gerente (manager) no puede cambiarlo: 403 y no se consulta ni se guarda nada', async () => {
      asRoles(['manager']);

      await expect(
        service.updateSettings({
          general: { slug: 'tienda-nueva', timezone: 'America/Lima' },
        }),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.SYS_FORBIDDEN_001.code,
        status: 403,
      });

      expect(scopeless.stores.findFirst).not.toHaveBeenCalled();
      expect(prisma.stores.update).not.toHaveBeenCalled();
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    });

    it('un gerente que reenvía el slug de siempre guarda el resto de General', async () => {
      asRoles(['manager']);

      await expect(
        service.updateSettings({
          general: { slug: 'tienda-vieja', timezone: 'America/Lima' },
        }),
      ).resolves.toBeDefined();

      // `general.timezone` también vive en `stores`: ninguna escritura lleva slug.
      for (const [args] of prisma.stores.update.mock.calls) {
        expect(args.data.slug).toBeUndefined();
      }
      const saved =
        prisma.store_settings.upsert.mock.calls[0][0].update.settings;
      expect(saved.general.timezone).toBe('America/Lima');
    });

    it('un administrador (admin) sí puede cambiarlo', async () => {
      asRoles(['admin']);

      await service.updateSettings({ general: { slug: 'tienda-nueva' } });

      expect(prisma.stores.update).toHaveBeenCalledWith({
        where: { id: STORE_ID },
        data: { slug: 'tienda-nueva' },
      });
    });
  });

  it('el cambio de slug queda en la auditoría de settings con el valor anterior y el nuevo', async () => {
    await service.updateSettings({ general: { slug: 'tienda-nueva' } });

    expect(audit.logUpdate).toHaveBeenCalledWith(
      15,
      AuditResource.SETTINGS,
      STORE_ID,
      null,
      { slug: { old: 'tienda-vieja', new: 'tienda-nueva' } },
      expect.objectContaining({ store_id: STORE_ID }),
    );
  });

  /**
   * P2-3 de la revisión r3 — el slug era la primera escritura: si algo fallaba
   * después, quedaba cambiado. Ahora va último y en la misma transacción que
   * el JSON de settings.
   */
  describe('escritura atómica (r4)', () => {
    it('el slug y el JSON de settings se escriben en la misma transacción', async () => {
      await service.updateSettings({
        general: { slug: 'tienda-nueva', timezone: 'America/Bogota' },
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      const slugWrite = prisma.stores.update.mock.invocationCallOrder.at(-1);
      const jsonWrite = prisma.store_settings.upsert.mock.invocationCallOrder[0];
      expect(slugWrite).toBeLessThan(jsonWrite);
    });

    // The JSON is always written under the row lock (QUI-1196); without a
    // slug change the store row is not touched.
    it('sin cambio de slug no se escribe el slug', async () => {
      await service.updateSettings({
        general: { slug: 'tienda-vieja', timezone: 'America/Bogota' },
      });

      for (const [args] of prisma.stores.update.mock.calls) {
        expect(args.data.slug).toBeUndefined();
      }
      expect(scopeless.stores.findFirst).not.toHaveBeenCalled();
      expect(prisma.store_settings.upsert).toHaveBeenCalled();
    });

    it('se re-valida dentro de la transacción: si otra tienda lo tomó, 409 y no se escribe nada', async () => {
      // Primera consulta (pre-check): libre. Segunda (dentro): ocupado.
      scopeless.stores.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 9 });

      await expect(
        service.updateSettings({ general: { slug: 'tienda-nueva' } }),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.STORE_SLUG_TAKEN.code,
        status: 409,
      });

      expect(scopeless.stores.findFirst).toHaveBeenCalledTimes(2);
      expect(prisma.stores.update).not.toHaveBeenCalled();
      expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
      expect(audit.logUpdate).not.toHaveBeenCalled();
    });

    it('si falla el guardado del JSON, la transacción falla entera y el slug no se audita', async () => {
      prisma.store_settings.upsert.mockRejectedValue(new Error('db caída'));
      let rolledBack = false;
      prisma.$transaction = jest.fn(async (fn: (t: any) => unknown) => {
        try {
          return await fn(tx);
        } catch (error) {
          rolledBack = true;
          throw error;
        }
      });

      await expect(
        service.updateSettings({ general: { slug: 'tienda-nueva' } }),
      ).rejects.toThrow('db caída');

      expect(rolledBack).toBe(true);
      expect(audit.logUpdate).not.toHaveBeenCalled();
    });
  });

  /**
   * P2-1 de la revisión r3 — la app móvil (no se puede actualizar) reenvía la
   * sección `general` completa tal como la leyó del GET. Si el slug viajara
   * en `general`, un slug viejo revertiría el que se cambió desde la web, o un
   * gerente recibiría 403 por editar otro campo.
   */
  describe('la app móvil reenvía General (r4)', () => {
    it('el GET expone el slug en `store_slug`, fuera de `general`', async () => {
      jest.spyOn(service, 'ensureDefaults').mockResolvedValue(undefined);

      const settings = await service.getSettings();

      expect(settings.store_slug).toBe('tienda-vieja');
      expect(settings.general).not.toHaveProperty('slug');
    });

    it.each([['owner'], ['manager']])(
      'como %s: reenviar General leído antes de que la web cambiara el slug no lo revierte ni bloquea',
      async (role) => {
        // La app leyó la configuración cuando el slug era `tienda-vieja`.
        jest.spyOn(service, 'ensureDefaults').mockResolvedValue(undefined);
        const leidoPorLaApp = await service.getSettings();

        // Desde la web se cambia el slug a `tienda-nueva`.
        prisma.stores.findUnique.mockResolvedValue({
          slug: 'tienda-nueva',
          organization_id: ORG_ID,
        });
        prisma.stores.update.mockClear();

        // La app guarda otro campo de General y reenvía la sección completa.
        asRoles([role]);
        await expect(
          service.updateSettings({
            general: { ...leidoPorLaApp.general, timezone: 'America/Lima' },
          } as any),
        ).resolves.toBeDefined();

        expect(scopeless.stores.findFirst).not.toHaveBeenCalled();
        for (const [args] of prisma.stores.update.mock.calls) {
          expect(args.data.slug).toBeUndefined();
        }
        const saved =
          prisma.store_settings.upsert.mock.calls[0][0].update.settings;
        expect(saved.general.timezone).toBe('America/Lima');
        expect(saved.general.slug).toBeUndefined();
      },
    );
  });

  it('sin cambio de slug no se audita ningún cambio de slug', async () => {
    await service.updateSettings({ general: { slug: 'tienda-vieja' } });

    const slugRows = audit.logUpdate.mock.calls.filter(
      ([, , , , newValues]) => newValues && 'slug' in newValues,
    );
    expect(slugRows).toHaveLength(0);
  });
});

describe('SettingsService.checkStoreSlugAvailability (QUI-1003 r2)', () => {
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
        findUnique: jest.fn().mockResolvedValue({ organization_id: ORG_ID }),
      },
    };
    service = new SettingsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('disponible: consulta la organización excluyendo la tienda del contexto', async () => {
    await expect(
      service.checkStoreSlugAvailability('tienda-nueva'),
    ).resolves.toEqual({ available: true });

    expect(scopeless.stores.findFirst).toHaveBeenCalledWith({
      where: {
        organization_id: ORG_ID,
        slug: 'tienda-nueva',
        id: { not: STORE_ID },
      },
      select: { id: true },
    });
  });

  it('ocupado por otra tienda de la organización', async () => {
    scopeless.stores.findFirst.mockResolvedValue({ id: 9 });

    await expect(
      service.checkStoreSlugAvailability('tienda-sur'),
    ).resolves.toEqual({ available: false, reason: 'taken' });
  });

  it('formato inválido: no disponible sin consultar la base', async () => {
    await expect(
      service.checkStoreSlugAvailability('Tienda Sur'),
    ).resolves.toEqual({ available: false, reason: 'invalid' });
    expect(scopeless.stores.findFirst).not.toHaveBeenCalled();
  });

  it('sin tienda en el contexto: STORE_CONTEXT_001', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({} as any);

    await expect(
      service.checkStoreSlugAvailability('tienda-nueva'),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.STORE_CONTEXT_001.code });
  });
});
