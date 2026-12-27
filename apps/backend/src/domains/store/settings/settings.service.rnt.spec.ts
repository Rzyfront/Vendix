import { SettingsService } from './settings.service';
import { SettingsController } from './settings.controller';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';

/** QUI-1441 · Un solo RNT: el de Hotelería y el de la información legal. */
describe('SettingsService — RNT de la tienda', () => {
  let service: SettingsService;
  let stored: any;
  let industries: string[];

  beforeEach(() => {
    jest.restoreAllMocks();
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 10, user_id: 15 } as any);
    stored = {
      fiscal_data: { nit: '900123456' },
      hospitality: { check_in_time: '14:00', rnt_number: ' 12345 ' },
    };
    industries = ['service'];
    const prisma: any = {
      store_settings: {
        findUnique: jest.fn(async () => ({ store_id: 10, settings: stored })),
        upsert: jest.fn(async ({ update }: any) => {
          if (update.settings) stored = update.settings;
          return { settings: stored };
        }),
        update: jest.fn(async ({ data }: any) => {
          stored = data.settings;
        }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (run: (tx: unknown) => unknown) => run(prisma)),
      withoutScope: () => ({ stores: { findUnique: jest.fn(async () => ({ industries })) } }),
    };
    service = new SettingsService(
      prisma as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { logUpdate: jest.fn().mockResolvedValue(undefined) } as any,
      {} as any,
      {} as any,
      { countOpenSessions: jest.fn() } as any,
      { invalidateStore: jest.fn() } as any,
    );
  });

  it('lee el que ya registró Hotelería y dice si la tienda es turística', async () => {
    await expect(service.getRnt()).resolves.toEqual({ rnt_number: '12345', is_tourism: false });
    industries = ['restaurant', 'hospitality'];
    stored = {};
    await expect(service.getRnt()).resolves.toEqual({ rnt_number: '', is_tourism: true });
  });

  it('guarda solo ese dato, donde lo lee Hotelería', async () => {
    await expect(service.saveRnt(' 67890 ')).resolves.toBe('67890');
    expect(stored).toEqual({
      fiscal_data: { nit: '900123456' },
      hospitality: { check_in_time: '14:00', rnt_number: '67890' },
    });
  });

  it('guarda solo el número aunque se escriba «RNT 12345»', async () => {
    await expect(service.saveRnt(' RNT 12345 ')).resolves.toBe('12345');
    expect(stored.hospitality.rnt_number).toBe('12345');
  });

  it('una tienda sin Hotelería lo puede agregar y quitar', async () => {
    stored = { fiscal_data: { nit: '900123456' } };
    await service.saveRnt('555');
    expect(stored.hospitality).toEqual({ rnt_number: '555' });
    await expect(service.saveRnt('  ')).resolves.toBe('');
    await expect(service.getRnt()).resolves.toMatchObject({ rnt_number: '' });
  });

  it('guardar otro ajuste sin enviar el RNT conserva el guardado mientras tanto en Datos fiscales', async () => {
    const { prisma } = service as any;
    // La primera lectura es de antes del cambio; la del candado ya trae 67890.
    const before = structuredClone(stored);
    stored.hospitality.rnt_number = '67890';
    prisma.store_settings.findUnique.mockResolvedValueOnce({ store_id: 10, settings: before });
    await service.updateSettings({ hospitality: { check_out_time: '11:00' } } as any);
    expect(stored.hospitality).toMatchObject({ check_out_time: '11:00', rnt_number: '67890' });

    prisma.store_settings.findUnique.mockResolvedValueOnce({ store_id: 10, settings: before });
    await service.updateSettings({ inventory: { low_stock_threshold: 5 } } as any);
    expect(stored.hospitality.rnt_number).toBe('67890');
  });

  it('en Hotelería se puede cambiar y borrar', async () => {
    await service.updateSettings({ hospitality: { rnt_number: '555' } } as any);
    expect(stored.hospitality.rnt_number).toBe('555');
    await service.updateSettings({ hospitality: { rnt_number: '' } } as any);
    await expect(service.getRnt()).resolves.toMatchObject({ rnt_number: '' });
  });

  it('pide los permisos de la información legal', () => {
    const permissions = (handler: unknown) => Reflect.getMetadata(PERMISSIONS_KEY, handler as object);
    expect(permissions(SettingsController.prototype.getRnt)).toEqual(['store:settings:fiscal_data:read']);
    expect(permissions(SettingsController.prototype.saveRnt)).toEqual(['store:settings:fiscal_data:write']);
  });
});
