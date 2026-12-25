import { SettingsService } from './settings.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-1396 — Como cajero, quiero que las pantallas abran rápido: leer la
 * configuración no debe escribir en la base ni repetir consultas.
 */
describe('SettingsService.getSettings — lectura (QUI-1396)', () => {
  const row = { store_id: 10, settings: { general: { currency: 'COP' } } };

  function setup(rows: unknown[]) {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 10, user_id: 15 } as any);
    const findSettings = jest.fn();
    rows.forEach((value) => findSettings.mockResolvedValueOnce(value));
    const prisma = {
      store_settings: { findUnique: findSettings, upsert: jest.fn() },
      stores: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 10, name: 'Tienda', slug: 'tienda' }),
      },
      addresses: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service: SettingsService = Object.assign(
      Object.create(SettingsService.prototype),
      {
        prisma,
        s3Service: { signUrl: jest.fn(async (key: unknown) => key) },
        migrator: {
          migrate: (raw: unknown) => ({ migrated: raw, changed: false }),
        },
      },
    );
    const ensure = jest
      .spyOn(service, 'ensureDefaults')
      .mockResolvedValue(undefined as any);
    return { service, prisma, ensure };
  }

  afterEach(() => jest.restoreAllMocks());

  it('con la configuración guardada lee una vez y no escribe', async () => {
    const { service, prisma, ensure } = setup([row]);
    const settings: any = await service.getSettings();
    expect(settings.general.currency).toBe('COP');
    expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.stores.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.addresses.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.store_settings.upsert).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
  });

  it('una tienda sin configuración la recibe creada', async () => {
    const { service, prisma, ensure } = setup([null, row]);
    const settings: any = await service.getSettings();
    expect(ensure).toHaveBeenCalledWith(10);
    expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(2);
    expect(settings.general.currency).toBe('COP');
  });
});
