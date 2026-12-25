import { SettingsService } from './settings.service';
import { SettingsController } from './settings.controller';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';

/** QUI-1392 · Orden del panel para toda la tienda. */
describe('SettingsService — orden del panel de la tienda', () => {
  const order = { modules: ['products', 'orders'], submodules: {} };
  const panel_order = { STORE_ADMIN: order };

  let service: SettingsService;
  let stored: any;
  let prisma: any;
  let auditService: { logUpdate: jest.Mock };
  let eventEmitter: { emit: jest.Mock };

  beforeEach(() => {
    jest.restoreAllMocks();
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 10, user_id: 15 } as any);
    jest.spyOn(RequestContextService, 'getRoles').mockReturnValue(['owner'] as any);

    stored = {
      inventory: { low_stock_threshold: 3 },
      panel_ui: { STORE_ADMIN: { marketing: false } },
    };
    const write = async ({ update, data }: any) => {
      stored = (update ?? data).settings ?? stored;
      return { store_id: 10, settings: stored };
    };
    prisma = {
      store_settings: {
        findUnique: jest.fn(async () => ({ store_id: 10, settings: stored })),
        upsert: jest.fn(write),
        update: jest.fn(write),
      },
      default_templates: { findFirst: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (run: (tx: unknown) => unknown) => run(prisma)),
      stores: { findUnique: jest.fn(), update: jest.fn() },
    };
    auditService = { logUpdate: jest.fn().mockResolvedValue(undefined) };
    service = new SettingsService(
      prisma as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      auditService as any,
      {} as any,
      {} as any,
      { countOpenSessions: jest.fn() } as any,
      { invalidateStore: jest.fn() } as any,
    );
  });

  it('pide el permiso que ya protege la configuración del negocio', () => {
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, SettingsController.prototype.savePanelOrder),
    ).toEqual(['store:settings:update']);
  });

  it('guarda solo el orden y deja igual lo apagado y lo demás', async () => {
    const before = stored;
    await expect(service.savePanelOrder(order)).resolves.toEqual(panel_order);
    expect(stored).toEqual({ ...before, panel_order });
    expect(auditService.logUpdate).toHaveBeenCalledTimes(1);
  });

  it('con las listas vacías vuelve al orden recomendado', async () => {
    const before = stored;
    stored = { ...before, panel_order };
    await expect(service.savePanelOrder({ modules: [], submodules: {} })).resolves.toBeNull();
    expect(stored).toEqual(before);
  });

  it('guardar otros ajustes conserva el orden e ignora el que mande el formulario', async () => {
    stored = { ...stored, panel_order };
    await service.updateSettings({
      inventory: { low_stock_threshold: 8 },
      panel_order: { STORE_ADMIN: { modules: ['pos'], submodules: {} } },
    } as any);
    expect(stored.inventory.low_stock_threshold).toBe(8);
    expect(stored.panel_order).toEqual(panel_order);
  });

  it('una tienda sin orden guardado sigue sin él al guardar otros ajustes', async () => {
    await service.updateSettings({ inventory: { low_stock_threshold: 8 } } as any);
    expect(stored).not.toHaveProperty('panel_order');
  });

  it('guardar la marca conserva el orden', async () => {
    stored = { ...stored, panel_order };
    await (service as any).saveBranding(10, { name: 'Nueva' });
    expect(stored.branding.name).toBe('Nueva');
    expect(stored.panel_order).toEqual(panel_order);
  });
});
